import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AuthStorage, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore, withOAuthAccess } from "@oh-my-pi/pi-ai";
import type { OAuthCredential, RemoteOAuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	type CredentialBlockResponse,
	type FetchSnapshotResult,
	RemoteAuthCredentialStore,
	type RemoteAuthCredentialStoreOptions,
	type SnapshotEntry,
	type SnapshotResponse,
	startAuthBroker,
	type UsageResponse,
} from "@oh-my-pi/pi-ai/auth-broker";
import { snapshotResponseSchema } from "@oh-my-pi/pi-ai/auth-broker/wire-schemas";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { serializeCredential } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type {
	UsageAmount,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageScope,
	UsageWindow,
} from "@oh-my-pi/pi-ai/usage";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";

function requireLimit(report: UsageReport, id: string): UsageLimit {
	const limit = report.limits.find(candidate => candidate.id === id);
	if (!limit) throw new Error(`expected ${id} limit`);
	return limit;
}

/** Percent limit for `provider:window[:tier]` ids; status follows `used`. */
function limit(
	id: string,
	used: number,
	extra: { scope?: Partial<UsageScope>; window?: Partial<UsageWindow>; amount?: Partial<UsageAmount> } = {},
): UsageLimit {
	const [provider, windowId, tier] = id.split(":");
	return {
		id,
		label: id,
		scope: { provider, windowId, ...(tier ? { tier } : {}), ...extra.scope },
		window: { id: windowId, label: windowId, ...extra.window },
		amount: { used, limit: 100, usedFraction: used / 100, unit: "percent", ...extra.amount },
		status: used >= 100 ? "exhausted" : "ok",
	};
}

function report(provider: string, metadata?: Record<string, unknown>, limits: UsageLimit[] = []): UsageReport {
	return { provider, fetchedAt: Date.now(), limits, ...(metadata ? { metadata } : {}) };
}

/** Client-side (broker-redacted) OAuth credential. */
function oauth(fields: Partial<Omit<RemoteOAuthCredential, "type" | "refresh">> = {}): RemoteOAuthCredential {
	return {
		type: "oauth",
		access: "remote-access",
		refresh: REMOTE_REFRESH_SENTINEL,
		expires: Date.now() + 120_000,
		...fields,
	};
}

/** Broker-host OAuth credential with a real refresh token. */
function serverOAuth(access: string, fields: Partial<OAuthCredential> = {}): OAuthCredential {
	return {
		type: "oauth",
		access,
		refresh: `${access}-refresh`,
		expires: Date.now() + 120_000,
		accountId: "account-1",
		email: "a@example.com",
		...fields,
	};
}

function entry(id: number, credential: SnapshotEntry["credential"], extra: Partial<SnapshotEntry> = {}): SnapshotEntry {
	const email = credential.type === "oauth" ? credential.email : undefined;
	return {
		id,
		provider: "anthropic",
		credential,
		identityKey: email ? `email:${email}` : null,
		rotatesInMs: null,
		...extra,
	};
}

function snapshot(credentials: SnapshotEntry[] = [], generation = 1): SnapshotResponse {
	const now = Date.now();
	return {
		generation,
		generatedAt: now,
		serverNowMs: now,
		refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
		credentials,
	};
}

function offlineClient(): AuthBrokerClient {
	return new AuthBrokerClient({ url: "http://127.0.0.1:9", token: "unused" });
}

/** A background snapshot fetch that never settles, like a broker long-poll with nothing newer. */
function parkedSnapshotFetch(): Promise<FetchSnapshotResult> {
	return Promise.withResolvers<FetchSnapshotResult>().promise;
}

function spyRefresh(access: string, ttlMs = 120_000) {
	return vi
		.spyOn(oauthUtils, "refreshOAuthToken")
		.mockResolvedValue(serverOAuth(access, { expires: Date.now() + ttlMs }));
}

const ANTHROPIC_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const savedEnv: Partial<Record<(typeof ANTHROPIC_ENV)[number], string | undefined>> = {};
const disposables: { close(): void }[] = [];
function track<T extends { close(): void }>(value: T): T {
	disposables.push(value);
	return value;
}

describe("RemoteAuthCredentialStore + AuthStorage integration", () => {
	let serverStore: SqliteAuthCredentialStore;
	let serverStorage: AuthStorage;
	let handle: AuthBrokerServerHandle;
	const token = "remote-bearer";
	let testUsageProviders: Map<string, UsageProvider> | undefined;

	beforeEach(async () => {
		testUsageProviders = undefined;
		for (const key of ANTHROPIC_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		serverStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		// Expired so refresh is forced.
		await serverStore.saveOAuth("anthropic", serverOAuth("server-access-1", { expires: Date.now() - 60_000 }));
		serverStorage = new AuthStorage(serverStore, {
			usageProviderResolver: provider =>
				testUsageProviders
					? testUsageProviders.get(provider)
					: provider === "anthropic"
						? claudeUsage.claudeUsageProvider
						: undefined,
		});
		await serverStorage.credentials.reload();
		handle = startAuthBroker({
			storage: serverStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		for (const disposable of disposables.splice(0).reverse()) disposable.close();
		await handle.close();
		serverStorage.close();
		serverStore.close();
		for (const key of ANTHROPIC_ENV) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	function brokerClient(timeoutMs?: number): AuthBrokerClient {
		return new AuthBrokerClient({ url: handle.url, token, timeoutMs });
	}

	/** Remote store over the live test broker, seeded from its current snapshot. */
	async function brokerStore(options: Partial<RemoteAuthCredentialStoreOptions> = {}) {
		const client = options.client ?? brokerClient();
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		const store = track(new RemoteAuthCredentialStore({ initialSnapshot: initial.snapshot, ...options, client }));
		return { client, store, snapshot: initial.snapshot };
	}

	async function brokerStorage(options: Partial<RemoteAuthCredentialStoreOptions> = {}) {
		const { store } = await brokerStore(options);
		const storage = track(new AuthStorage(store));
		await storage.credentials.reload();
		return { store, storage };
	}

	/** Remote store whose broker is unreachable; `fetchUsage` is spied (and mocked when `reports` is given). */
	function offlineStore(options: Partial<RemoteAuthCredentialStoreOptions> & { reports?: UsageReport[] } = {}) {
		const { reports, ...rest } = options;
		const client = rest.client ?? offlineClient();
		const fetchUsage = vi.spyOn(client, "fetchUsage");
		if (reports) fetchUsage.mockResolvedValue({ generatedAt: Date.now(), reports });
		const store = track(
			new RemoteAuthCredentialStore({ streamSnapshots: false, initialSnapshot: snapshot(), ...rest, client }),
		);
		return { client, store, fetchUsage };
	}

	test("dispatches cold and pinned credentials while the broker quota request is pending", async () => {
		const accounts = ["first", "second"].map(id =>
			oauth({ accountId: id, email: `${id}@example.com`, access: id, expires: Date.now() + 3_600_000 }),
		);
		const { store, fetchUsage } = offlineStore({
			initialSnapshot: snapshot(accounts.map((account, index) => entry(index + 1, account))),
		});
		const pending = Promise.withResolvers<UsageResponse>();
		fetchUsage.mockReturnValue(pending.promise);
		const storage = track(new AuthStorage(store));
		await storage.credentials.reload();
		try {
			const selected = await storage.keys.get("anthropic", "session");
			expect(selected === "first" || selected === "second").toBe(true);
			expect(await storage.keys.get("anthropic", "session")).toBe(selected);
			expect(fetchUsage).toHaveBeenCalledTimes(1);
			pending.resolve({
				generatedAt: Date.now(),
				reports: accounts.map(account =>
					report("anthropic", { accountId: account.accountId, email: account.email }, [
						limit("anthropic:5h", account.access === selected ? 100 : 10, { scope: { shared: true } }),
					]),
				),
			});
			await store.fetchUsageReports(undefined, "anthropic");
			expect(await storage.keys.get("anthropic", "session")).toBe(selected === "first" ? "second" : "first");
		} finally {
			pending.resolve({ generatedAt: Date.now(), reports: [] });
		}
	});

	async function freshenServerCredential() {
		const [row] = serverStore.listAuthCredentials("anthropic");
		if (row?.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const credential = { ...row.credential, expires: Date.now() + 3_600_000 };
		serverStore.updateAuthCredential(row.id, credential);
		await serverStorage.credentials.reload();
		return { id: row.id, credential };
	}

	test("client-side AuthStorage refreshes via broker override, never via local OAuth path", async () => {
		// Outside Anthropic's 5-minute renewal window.
		const refreshSpy = spyRefresh("server-access-rotated", 3_600_000);
		const { client, store, snapshot } = await brokerStore();
		expect(snapshot.credentials).toHaveLength(1);
		let overrideCalls = 0;
		const storage = track(
			new AuthStorage(store, {
				refreshOAuthCredential: async (_provider, credentialId) => {
					overrideCalls += 1;
					const { entry } = await client.refreshCredential(credentialId);
					if (entry.credential.type !== "oauth") throw new Error("unexpected");
					const { access, expires, accountId, email } = entry.credential;
					return { access, refresh: REMOTE_REFRESH_SENTINEL, expires, accountId, email };
				},
			}),
		);
		await storage.credentials.reload();

		expect(await storage.keys.get("anthropic")).toBe("server-access-rotated");
		expect(overrideCalls).toBe(1);
		// The local oauth refresh helper was used exactly once — by the broker server.
		expect(refreshSpy).toHaveBeenCalledTimes(1);
	});

	test.each([
		{ status: 401, removed: false },
		{ status: 403, removed: false },
		{ status: 401, removed: true },
	])("retries a sibling API key after $status (removed: $removed)", async ({ status, removed }) => {
		await serverStorage.credentials.set("custom-host", [
			{ type: "api_key", key: "key-a", source: "login" },
			{ type: "api_key", key: "key-b", source: "login" },
		]);
		// Keep the client's original snapshot even if a peer removes the key during the request.
		const { store, storage } = await brokerStorage({ streamSnapshots: false, backgroundIdleMs: 0 });
		const refresh = vi.spyOn(store.client, "refreshCredential");
		const block = vi.spyOn(store.client, "upsertCredentialBlock");
		const resolver = storage.keys.resolver("custom-host", { sessionId: "session" });
		const first = await storage.keys.getWithCredential("custom-host", "session");
		if (first?.credentialId === undefined) throw new Error("expected stored API key");
		const id = first.credentialId;
		const attempts: string[] = [];
		const result = await withAuth(resolver, async key => {
			attempts.push(key);
			if (key !== first.apiKey) return "ok";
			if (removed) expect(await serverStorage.credentials.removeById("custom-host", id)).toBe(true);
			throw new ProviderHttpError("authentication_error", status);
		});

		expect(result).toBe("ok");
		expect(attempts).toEqual([first.apiKey, first.apiKey === "key-a" ? "key-b" : "key-a"]);
		expect(refresh).not.toHaveBeenCalled();
		const write = block.mock.results[0]!.value;
		if (removed) {
			await expect(write).rejects.toMatchObject({ status: 404 });
		} else {
			await write;
			expect(serverStore.getCredentialBlock(id, "custom-host:api_key", "auth")).toBeGreaterThan(Date.now());
		}
	});

	test("a rejected API key with no sibling surfaces the provider error without an OAuth refresh", async () => {
		await serverStorage.credentials.set("custom-host", { type: "api_key", key: "only", source: "login" });
		const { store, storage } = await brokerStorage();
		const refresh = vi.spyOn(store.client, "refreshCredential");
		const [row] = store.listAuthCredentials("custom-host");
		const refused = new ProviderHttpError("authentication_error", 401);
		const attempt = vi.fn(async () => {
			throw refused;
		});
		await expect(withAuth(storage.keys.resolver("custom-host"), attempt)).rejects.toBe(refused);
		expect(attempt).toHaveBeenCalledTimes(1);
		expect(refresh).not.toHaveBeenCalled();
		expect(store.getCredentialBlock(row!.id, "custom-host:api_key", "auth")).toBeGreaterThan(Date.now());
	});

	test("suspect credential refresh updates the client snapshot from the broker response", async () => {
		const refreshSpy = spyRefresh("server-access-after-401");
		const { store, snapshot } = await brokerStore();
		await store.markCredentialSuspect(snapshot.credentials[0]!.id);
		expect(store.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([
			expect.objectContaining({
				type: "oauth",
				access: "server-access-after-401",
				refresh: REMOTE_REFRESH_SENTINEL,
			}),
		]);
		expect(refreshSpy).toHaveBeenCalledTimes(1);
	});

	test.each([
		["logout", undefined],
		["re-login", "server-access-relogin"],
	] as const)("a refresh reply delayed past a broker %s cannot overwrite the newer state", async (_, relogin) => {
		spyRefresh("server-access-rotated");
		const streaming = Promise.withResolvers<void>();
		const { client, store, snapshot } = await brokerStore({ onSnapshot: () => streaming.resolve() });
		const entry = snapshot.credentials[0];
		if (entry?.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const replyParked = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		const refresh = client.refreshCredential.bind(client);
		vi.spyOn(client, "refreshCredential").mockImplementation(async (...args) => {
			const reply = await refresh(...args);
			replyParked.resolve();
			await releaseReply.promise;
			return reply;
		});
		const accessTokens = () =>
			store.listAuthCredentials("anthropic").map(row => row.credential.type === "oauth" && row.credential.access);
		const expected = relogin ? [relogin] : [];
		await streaming.promise;
		const outcome = store.refreshOAuthCredential("anthropic", entry.id, entry.credential).then(
			credential => credential.access,
			() => "rejected",
		);
		await replyParked.promise;
		if (relogin) await brokerClient().uploadCredential("anthropic", serverOAuth(relogin));
		else await brokerClient().disableCredential(entry.id, "logout");
		await store.refreshSnapshot();
		expect(accessTokens()).toEqual(expected);

		releaseReply.resolve();
		expect(await outcome).toBe(relogin ?? "rejected");
		expect(accessTokens()).toEqual(expected);
	});

	test("invalidated OAuth tokens disable the remote row and rotate to a sibling", async () => {
		await serverStore.upsertAuthCredential(
			"anthropic",
			serverOAuth("server-access-2", { accountId: "account-2", email: "b@example.com" }),
		);
		await serverStorage.credentials.reload();
		const [failed] = serverStore.listAuthCredentials("anthropic");
		if (failed?.credential.type !== "oauth") throw new Error("expected failed OAuth row");
		const client = brokerClient();
		const disableIfMatches = vi.spyOn(client, "disableCredentialIfMatchesStrict");
		const { storage } = await brokerStorage({ client });

		const rotated = await storage.limits.rotate("anthropic", "invalidated-session", {
			error: new Error("Encountered invalidated oauth token for user, failing request"),
			apiKey: failed.credential.access,
			credentialId: failed.id,
		});

		expect(rotated.switched).toBe(true);
		expect(disableIfMatches).toHaveBeenCalledTimes(1);
		expect(await disableIfMatches.mock.results[0]!.value).toBe("disabled");
		expect(serverStore.listAuthCredentials("anthropic").map(row => row.id)).not.toContain(failed.id);
		const next = await storage.oauth.access("anthropic", "invalidated-session");
		expect(next?.credentialId).not.toBe(failed.id);
	});

	test("a refused invalidated-token disable preserves another session's account pin", async () => {
		await serverStore.upsertAuthCredential(
			"anthropic",
			serverOAuth("server-access-2", { accountId: "account-2", email: "b@example.com" }),
		);
		await serverStorage.credentials.reload();
		const [stale, sibling] = serverStore.listAuthCredentials("anthropic");
		if (stale?.credential.type !== "oauth" || sibling?.credential.type !== "oauth") {
			throw new Error("expected OAuth rows");
		}
		const { store, storage } = await brokerStorage();
		expect(storage.sessions.pin("anthropic", "other-session", sibling.id)).toBe(true);
		expect(storage.oauth.accounts("anthropic", "other-session").find(account => account.active)?.credentialId).toBe(
			sibling.id,
		);

		serverStore.updateAuthCredential(stale.id, {
			...stale.credential,
			access: "server-access-3",
			expires: Date.now() + 120_000,
		});
		await serverStorage.credentials.reload();

		const rotated = await storage.limits.rotate("anthropic", "invalidated-other-session", {
			error: new Error("Encountered invalidated oauth token for user, failing request"),
			apiKey: stale.credential.access,
			credentialId: stale.id,
		});

		expect(rotated.switched).toBe(true);
		expect(storage.oauth.accounts("anthropic", "other-session").find(account => account.active)?.credentialId).toBe(
			sibling.id,
		);
		expect(store.listAuthCredentials("anthropic").find(row => row.id === stale.id)?.credential).toMatchObject({
			access: "server-access-3",
		});
	});

	test("a refused invalidated disable still retries after a missed rotation", async () => {
		await serverStore.upsertAuthCredential(
			"anthropic",
			serverOAuth("server-access-2", {
				accountId: "account-2",
				email: "b@example.com",
				expires: Date.now() + 3_600_000,
			}),
		);
		await serverStorage.credentials.reload();
		const [stale] = serverStore.listAuthCredentials("anthropic");
		if (stale?.credential.type !== "oauth") throw new Error("expected OAuth row");
		const staleAccess = stale.credential.access;
		serverStore.updateAuthCredential(stale.id, { ...stale.credential, expires: Date.now() + 3_600_000 });
		await serverStorage.credentials.reload();
		const { storage } = await brokerStorage({ streamSnapshots: false, backgroundIdleMs: 0 });
		serverStore.updateAuthCredential(stale.id, {
			...stale.credential,
			access: "server-access-3",
			expires: Date.now() + 3_600_000,
		});
		await serverStorage.credentials.reload();

		const attempted: string[] = [];
		const result = await withOAuthAccess(storage, "anthropic", async access => {
			attempted.push(access.accessToken);
			if (access.accessToken === staleAccess) {
				throw new Error("Encountered invalidated oauth token for user, failing request");
			}
			return access.accessToken;
		});

		expect(result).toBe("server-access-2");
		expect(attempted).toEqual(["server-access-1", "server-access-2"]);
	});

	test("a late rejection with an updated mirror retries once using the newer bearer", async () => {
		await serverStore.upsertAuthCredential(
			"anthropic",
			serverOAuth("server-access-2", {
				accountId: "account-2",
				email: "b@example.com",
				expires: Date.now() + 3_600_000,
			}),
		);
		await serverStorage.credentials.reload();
		const [first] = serverStore.listAuthCredentials("anthropic");
		if (first?.credential.type !== "oauth") throw new Error("expected OAuth row");
		const staleAccess = first.credential.access;
		serverStore.updateAuthCredential(first.id, { ...first.credential, expires: Date.now() + 3_600_000 });
		await serverStorage.credentials.reload();
		const { store, storage } = await brokerStorage({ streamSnapshots: false, backgroundIdleMs: 0 });
		expect(storage.sessions.pin("anthropic", "pinned", first.id)).toBe(true);
		serverStore.updateAuthCredential(first.id, {
			...first.credential,
			access: "server-access-3",
			expires: Date.now() + 3_600_000,
		});
		await serverStorage.credentials.reload();
		await store.refreshSnapshot();
		await storage.credentials.reload();
		expect(storage.oauth.accounts("anthropic", "pinned").find(account => account.active)?.credentialId).toBe(
			first.id,
		);

		const attempted: string[] = [];
		const result = await withOAuthAccess(
			storage,
			"anthropic",
			async access => {
				attempted.push(access.accessToken);
				if (access.accessToken === staleAccess) {
					throw new Error("Encountered invalidated oauth token for user, failing request");
				}
				return access.accessToken;
			},
			{
				sessionId: "pinned",
				seed: {
					accessToken: staleAccess,
					credentialId: first.id,
					accountId: first.credential.accountId,
					email: first.credential.email,
				},
			},
		);

		expect(result).toBe("server-access-3");
		expect(attempted).toEqual(["server-access-1", "server-access-3"]);
		const observed = await brokerClient().fetchSnapshot();
		if (observed.status !== 200) throw new Error("expected broker snapshot");
		expect(observed.snapshot.credentials.find(entry => entry.id === first.id)?.blocks ?? []).toEqual([]);
	});

	test.each([false, true])(
		"a single-account late rejection retries the adopted successor (mirror updated: %s)",
		async updated => {
			const [row] = serverStore.listAuthCredentials("anthropic");
			if (row?.credential.type !== "oauth") throw new Error("expected OAuth row");
			const staleAccess = row.credential.access;
			serverStore.updateAuthCredential(row.id, { ...row.credential, expires: Date.now() + 3_600_000 });
			await serverStorage.credentials.reload();
			const { store, storage } = await brokerStorage({ streamSnapshots: false, backgroundIdleMs: 0 });
			serverStore.updateAuthCredential(row.id, {
				...row.credential,
				access: "server-access-3",
				expires: Date.now() + 3_600_000,
			});
			await serverStorage.credentials.reload();
			if (updated) {
				await store.refreshSnapshot();
				await storage.credentials.reload();
			}

			const attempted: string[] = [];
			const result = await withOAuthAccess(
				storage,
				"anthropic",
				async access => {
					attempted.push(access.accessToken);
					if (access.accessToken === staleAccess) {
						throw new Error("Encountered invalidated oauth token for user, failing request");
					}
					return access.accessToken;
				},
				{
					seed: {
						accessToken: staleAccess,
						credentialId: row.id,
						accountId: row.credential.accountId,
						email: row.credential.email,
					},
				},
			);

			expect(result).toBe("server-access-3");
			expect(attempted).toEqual(["server-access-1", "server-access-3"]);
			const observed = await brokerClient().fetchSnapshot();
			if (observed.status !== 200) throw new Error("expected broker snapshot");
			expect(observed.snapshot.credentials.find(entry => entry.id === row.id)?.blocks ?? []).toEqual([]);
		},
	);

	test("a failed broker refresh blocks the failed account and uses its sibling", async () => {
		const [failed] = serverStore.listAuthCredentials("anthropic");
		if (failed?.credential.type !== "oauth") throw new Error("expected OAuth row");
		serverStore.updateAuthCredential(failed.id, { ...failed.credential, expires: Date.now() + 3_600_000 });
		await serverStore.upsertAuthCredential(
			"anthropic",
			serverOAuth("server-access-2", {
				accountId: "account-2",
				email: "b@example.com",
				expires: Date.now() + 3_600_000,
			}),
		);
		await serverStorage.credentials.reload();
		const failing = new AuthBrokerClient({
			url: handle.url,
			token: "remote-bearer",
			fetchImpl: Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					if (String(input).includes("/refresh")) return Response.json({ error: "broker down" }, { status: 500 });
					return fetch(input, init);
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const { storage } = await brokerStorage({ client: failing, streamSnapshots: false, backgroundIdleMs: 0 });
		expect(storage.sessions.pin("anthropic", "failing", failed.id)).toBe(true);

		await expect(
			storage.limits.rotate("anthropic", "failing", {
				credentialId: failed.id,
				apiKey: failed.credential.access,
				error: new Error("HTTP 401"),
			}),
		).rejects.toThrow("500");

		expect(await storage.keys.get("anthropic", "failing")).toBe("server-access-2");
	});

	test("a failed snapshot refresh blocks the failed account and uses its sibling", async () => {
		const [failed] = serverStore.listAuthCredentials("anthropic");
		if (failed?.credential.type !== "oauth") throw new Error("expected OAuth row");
		serverStore.updateAuthCredential(failed.id, { ...failed.credential, expires: Date.now() + 3_600_000 });
		await serverStore.upsertAuthCredential(
			"anthropic",
			serverOAuth("server-access-2", {
				accountId: "account-2",
				email: "b@example.com",
				expires: Date.now() + 3_600_000,
			}),
		);
		await serverStorage.credentials.reload();
		let failSnapshot = false;
		const failing = new AuthBrokerClient({
			url: handle.url,
			token: "remote-bearer",
			fetchImpl: Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					if (failSnapshot && String(input).includes("/v1/snapshot")) {
						return Response.json({ error: "broker down" }, { status: 500 });
					}
					return fetch(input, init);
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const { storage } = await brokerStorage({ client: failing, streamSnapshots: false, backgroundIdleMs: 0 });
		expect(storage.sessions.pin("anthropic", "snapshot-failing", failed.id)).toBe(true);
		failSnapshot = true;

		await expect(
			storage.limits.rotate("anthropic", "snapshot-failing", {
				credentialId: failed.id,
				apiKey: failed.credential.access,
				error: new Error("HTTP 401"),
			}),
		).rejects.toThrow();

		expect(await storage.keys.get("anthropic", "snapshot-failing")).toBe("server-access-2");
		const observed = await brokerClient().fetchSnapshot();
		if (observed.status !== 200) throw new Error("expected broker snapshot");
		expect(observed.snapshot.credentials.find(entry => entry.id === failed.id)?.blocks ?? []).toEqual([]);
	});

	test("stale invalidateMatching keeps the pin and leaves the broker successor unblocked", async () => {
		const [stale] = serverStore.listAuthCredentials("anthropic");
		if (stale?.credential.type !== "oauth") throw new Error("expected OAuth row");
		const staleAccess = stale.credential.access;
		serverStore.updateAuthCredential(stale.id, { ...stale.credential, expires: Date.now() + 3_600_000 });
		await serverStorage.credentials.reload();
		const { storage } = await brokerStorage({ streamSnapshots: false, backgroundIdleMs: 0 });
		expect(storage.sessions.pin("anthropic", "pinned", stale.id)).toBe(true);
		serverStore.updateAuthCredential(stale.id, {
			...stale.credential,
			access: "server-access-3",
			expires: Date.now() + 3_600_000,
		});
		await serverStorage.credentials.reload();

		expect(await storage.limits.invalidateMatching("anthropic", staleAccess, { sessionId: "pinned" })).toBe(false);
		expect(storage.oauth.accounts("anthropic", "pinned").find(account => account.active)?.credentialId).toBe(
			stale.id,
		);
		const observed = await brokerClient().fetchSnapshot();
		if (observed.status !== 200) throw new Error("expected broker snapshot");
		expect(observed.snapshot.credentials.find(entry => entry.id === stale.id)?.blocks ?? []).toEqual([]);
	});

	test("digest recovery reads the broker's stored successor instead of a stale pool cache", async () => {
		const [row] = serverStore.listAuthCredentials("anthropic");
		if (row?.credential.type !== "oauth") throw new Error("expected OAuth row");
		serverStore.updateAuthCredential(row.id, {
			...row.credential,
			access: "server-access-b",
			expires: Date.now() + 3_600_000,
		});
		await serverStorage.credentials.reload();
		serverStore.updateAuthCredential(row.id, {
			...row.credential,
			access: "server-access-c",
			expires: Date.now() + 3_600_000,
		});

		const digest = new Bun.CryptoHasher("sha256").update("server-access-a").digest("hex");
		const { entry } = await brokerClient().refreshCredential(row.id, undefined, "auth-recovery", digest);

		expect(entry.credential).toMatchObject({ access: "server-access-c" });
	});

	test("getUsageReport coalesces parallel callers and matches by identity", async () => {
		const { store, fetchUsage } = offlineStore({
			reports: [report("anthropic", { email: "a@example.com" }), report("anthropic", { email: "b@example.com" })],
		});
		const credA = oauth({ access: "ax", email: "a@example.com" });
		const credB = { ...credA, email: "b@example.com" };

		const results = await Promise.all([
			store.getUsageReport("anthropic", credA),
			store.getUsageReport("anthropic", credB),
		]);
		expect(results.map(result => result?.metadata?.email)).toEqual(["a@example.com", "b@example.com"]);
		// Cached on the second call — parallel and later callers share one broker round-trip.
		expect((await store.getUsageReport("anthropic", credA))?.metadata?.email).toBe("a@example.com");
		expect(fetchUsage).toHaveBeenCalledTimes(1);

		// One provider's cache says nothing about another provider.
		expect(await store.getUsageReport("openai-codex", credA)).toBeNull();
		expect(fetchUsage).toHaveBeenCalledTimes(2);
		expect(fetchUsage).toHaveBeenNthCalledWith(1, { provider: "anthropic", maxAccountsPerProvider: 1 });
		expect(fetchUsage).toHaveBeenNthCalledWith(2, { provider: "openai-codex", maxAccountsPerProvider: 1 });
	});

	test("provider-scoped broker usage excludes unrelated probes without poisoning aggregate polls", async () => {
		const { id: anthropicId, credential } = await freshenServerCredential();
		await serverStore.upsertAuthCredential("openai-codex", {
			...credential,
			access: "codex-access",
			refresh: "codex-refresh",
			accountId: "codex-account",
		});
		await serverStorage.credentials.reload();
		const slowStarted = Promise.withResolvers<void>();
		const releaseSlow = Promise.withResolvers<void>();
		const anthropicReport = report("anthropic", { accountId: credential.accountId });
		const codexReport = report("openai-codex", { accountId: "codex-account" });
		const fastFetch = vi.fn(async () => anthropicReport);
		const slowFetch = vi.fn(async () => {
			slowStarted.resolve();
			await releaseSlow.promise;
			return codexReport;
		});
		testUsageProviders = new Map([
			["anthropic", { id: "anthropic", fetchUsage: fastFetch }],
			["openai-codex", { id: "openai-codex", fetchUsage: slowFetch }],
		]);
		const { store } = await brokerStore({ streamSnapshots: false });
		// Reports probed from a stored row carry that row's id (#19492).
		const codexId = serverStore.listAuthCredentials("openai-codex")[0]!.id;
		try {
			expect(await store.getUsageReport("anthropic", credential)).toEqual({
				...anthropicReport,
				metadata: { ...anthropicReport.metadata, credentialId: anthropicId },
			});
			expect(fastFetch).toHaveBeenCalledTimes(1);
			expect(slowFetch).not.toHaveBeenCalled();

			const aggregate = store.fetchUsageReports();
			await slowStarted.promise;
			releaseSlow.resolve();
			expect((await aggregate)?.map(report => report.provider).sort()).toEqual(["anthropic", "openai-codex"]);
			expect(fastFetch).toHaveBeenCalledTimes(1);
			expect(slowFetch).toHaveBeenCalledTimes(1);
			expect(await store.getUsageReport("openai-codex", { ...credential, accountId: "codex-account" })).toEqual({
				...codexReport,
				metadata: { ...codexReport.metadata, credentialId: codexId },
			});
		} finally {
			releaseSlow.resolve();
		}
	});

	test("cancelling one provider usage caller leaves its shared request available to peers", async () => {
		const credential = oauth({ accountId: "account-1" });
		const usage = report("anthropic", { accountId: "account-1" });
		const release = Promise.withResolvers<void>();
		const { store, fetchUsage } = offlineStore();
		fetchUsage.mockImplementation(async () => {
			await release.promise;
			return { generatedAt: Date.now(), reports: [usage] };
		});
		const controller = new AbortController();
		const cancelled = store.getUsageReport("anthropic", credential, controller.signal);
		const peer = store.getUsageReport("anthropic", credential);
		controller.abort();
		await expect(cancelled).rejects.toThrow();
		release.resolve();
		expect(await peer).toEqual(usage);
		expect(await store.getUsageReport("anthropic", credential)).toEqual(usage);
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	});

	test.each(["provider", "aggregate"])(
		"a failed usage scope does not hide a fresh successful %s report",
		async successfulScope => {
			const credential = oauth({ accountId: "account-1" });
			const usage = report("anthropic", { accountId: "account-1" });
			const { store, fetchUsage } = offlineStore();
			fetchUsage.mockImplementation(async options => {
				const scope = options?.provider === undefined ? "aggregate" : "provider";
				if (scope !== successfulScope) throw new Error("Usage scope unavailable");
				return { generatedAt: Date.now(), reports: [usage] };
			});
			await store.getUsageReport("anthropic", credential);
			await store.fetchUsageReports();
			expect(await store.getUsageReport("anthropic", credential)).toEqual(usage);
		},
	);

	test("broker block snapshots invalidate cached usage before the next fetchUsageReports", async () => {
		const client = offlineClient();
		const blockedUntilMs = Date.now() + 60_000;
		const identity = { accountId: "remote-account", email: "remote@example.com" };
		const row = entry(7, oauth(identity));
		const blocked = snapshot(
			[{ ...row, blocks: [{ providerKey: "anthropic:oauth", blockScope: "tier:fable", blockedUntilMs }] }],
			2,
		);
		vi.spyOn(client, "fetchSnapshot")
			.mockReturnValueOnce(parkedSnapshotFetch())
			.mockResolvedValueOnce({ status: 200, generation: 2, snapshot: blocked });
		const { store, fetchUsage } = offlineStore({ client, initialSnapshot: snapshot([row]) });
		const fable = (used: number, brokerFetch: string) => ({
			generatedAt: Date.now(),
			reports: [report("anthropic", { ...identity, brokerFetch }, [limit("anthropic:7d:fable", used)])],
		});
		fetchUsage.mockResolvedValueOnce(fable(10, "before-block")).mockResolvedValueOnce(fable(100, "after-block"));
		const summarize = (reports: UsageReport[] | null) =>
			reports?.map(r => [r.metadata?.brokerFetch, requireLimit(r, "anthropic:7d:fable").status]);

		expect(summarize(await store.fetchUsageReports())).toEqual([["before-block", "ok"]]);
		await store.refreshSnapshot();
		expect(store.getCredentialBlock(7, "anthropic:oauth", "tier:fable")).toBe(blockedUntilMs);
		expect(summarize(await store.fetchUsageReports())).toEqual([["after-block", "exhausted"]]);
		expect(fetchUsage).toHaveBeenCalledTimes(2);
	});

	test.each([undefined, "anthropic"])("usage failure keeps the 15s cache TTL (%s)", async provider => {
		const { store, fetchUsage } = offlineStore();
		fetchUsage.mockRejectedValue(new Error("broker offline"));
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);

		expect(await store.fetchUsageReports(undefined, provider)).toBeNull();
		// Within the TTL the cached null serves fetchUsageReports and getUsageReport alike.
		nowSpy.mockReturnValue(1_000_000 + 14_999);
		expect(await store.fetchUsageReports(undefined, provider)).toBeNull();
		expect(await store.getUsageReport("anthropic", oauth({ email: "a@example.com" }))).toBeNull();
		expect(fetchUsage).toHaveBeenCalledTimes(1);

		nowSpy.mockReturnValue(1_000_000 + 15_000 + 1);
		expect(await store.fetchUsageReports(undefined, provider)).toBeNull();
		expect(fetchUsage).toHaveBeenCalledTimes(2);
	});

	test("snapshot wire schema accepts entries with and without credential blocks", () => {
		const blocks = [
			{ providerKey: "anthropic:oauth", blockScope: "tier:fable", blockedUntilMs: Date.now() + 60_000 },
		];
		const validated = snapshotResponseSchema(
			snapshot([
				entry(1, oauth({ accountId: "account-1", email: "without-blocks@example.com" })),
				entry(2, oauth({ accountId: "account-2", email: "with-blocks@example.com" }), { blocks }),
			]),
		);
		if (validated instanceof type.errors) throw new Error(validated.summary);
		expect(validated.credentials.map(credential => credential.blocks)).toEqual([undefined, blocks]);
	});

	test("getUsageReport routes each org-scoped credential to its own org's report", async () => {
		// Two subscriptions (orgs) on one account email: matching by shared
		// email/account would hand the healthy Max credential the exhausted Team report.
		const shared = { accountId: "account-shared", email: "shared@example.com" };
		const cred = (id: number, orgId?: string) => oauth({ ...shared, access: `remote-access-${id}`, orgId });
		const orgEntry = (id: number, orgId: string) =>
			entry(id, cred(id, orgId), { identityKey: `email:shared@example.com|org:${orgId}` });
		const { store } = offlineStore({
			reports: [
				report("anthropic", { ...shared, orgId: "org-team" }, [limit("anthropic:5h", 100)]),
				report("anthropic", { ...shared, orgId: "org-max" }, [limit("anthropic:5h", 10)]),
			],
			initialSnapshot: snapshot([orgEntry(1, "org-team"), orgEntry(2, "org-max")]),
		});
		for (const [id, orgId, status] of [
			[1, "org-team", "exhausted"],
			[2, "org-max", "ok"],
		] as const) {
			const result = await store.getUsageReport("anthropic", cred(id, orgId));
			expect(result?.metadata?.orgId).toBe(orgId);
			expect(requireLimit(result!, "anthropic:5h").status).toBe(status);
		}
		// An org-less (legacy) credential must not receive an org-attributed sibling's pool.
		expect(await store.getUsageReport("anthropic", cred(3))).toBeNull();
		// Nor may an org-scoped credential receive an org-less report.
		const legacy = offlineStore({ reports: [report("anthropic", shared, [limit("anthropic:5h", 100)])] }).store;
		expect(await legacy.getUsageReport("anthropic", cred(4, "org-team"))).toBeNull();
	});

	test("getUsageReport gates same-org siblings on the member's email when their account ID is shared", async () => {
		// Two Team members share org and account ids but draw on per-user pools.
		const member = (name: string, orgId: string) =>
			oauth({ access: `remote-access-${name}`, accountId: "account-shared", email: `${name}@example.com`, orgId });
		const orgOnly = (orgId: string) => oauth({ access: "remote-access-org-only", orgId });
		const memberReport = (name: string, orgId: string, used: number) =>
			report("anthropic", { email: `${name}@example.com`, accountId: "account-shared", orgId }, [
				limit("anthropic:5h", used),
			]);
		// Bob's report precedes Alice's so a first-same-org match would hand his
		// pool to Alice; org-duo holds only Dave's report.
		const { store } = offlineStore({
			reports: [
				memberReport("bob", "org-team", 10),
				memberReport("alice", "org-team", 100),
				memberReport("dave", "org-duo", 50),
			],
		});
		const usedFor = async (credential: OAuthCredential) => {
			const result = await store.getUsageReport("anthropic", credential);
			return result && [result.metadata?.email, requireLimit(result, "anthropic:5h").amount.used];
		};
		expect(await usedFor(member("alice", "org-team"))).toEqual(["alice@example.com", 100]);
		expect(await usedFor(member("bob", "org-team"))).toEqual(["bob@example.com", 10]);
		// The lone same-org sibling report (Dave's) must not stand in for Erin's missing one.
		expect(await usedFor(member("erin", "org-duo"))).toBeNull();
		// Org-only credentials match on the org alone, but only when unambiguous.
		expect(await usedFor(orgOnly("org-duo"))).toEqual(["dave@example.com", 50]);
		expect(await usedFor(orgOnly("org-team"))).toBeNull();

		// Header-ingest overlays partition per member: Alice's merges into HER row.
		const overlay = memberReport("alice", "org-team", 90);
		expect(store.ingestUsageReport("anthropic", member("alice", "org-team"), overlay)).toBe(true);
		const merged = await store.fetchUsageReports();
		const usedByEmail = (email: string) =>
			requireLimit(
				merged!.find(r => r.metadata?.email === email)!,
				"anthropic:5h",
			).amount.used;
		expect([usedByEmail("alice@example.com"), usedByEmail("bob@example.com")]).toEqual([90, 10]);
		expect(await usedFor(member("bob", "org-team"))).toEqual(["bob@example.com", 10]);
	});

	test("does not trust a lone org-less candidate from a mixed aggregate without its base identity", async () => {
		const { store } = offlineStore({
			reports: [
				report("anthropic", { email: "alice@example.com", accountId: "account-alice", orgId: "org-team" }),
				report("anthropic", { email: "carol@example.com", accountId: "account-carol" }),
			],
		});
		const bobIdentity = { email: "bob@example.com", accountId: "account-bob" };
		const bob = oauth({ access: "remote-access-bob", ...bobIdentity });
		expect(await store.getUsageReport("anthropic", bob)).toBeNull();
		expect(store.ingestUsageReport("anthropic", bob, report("anthropic", bobIdentity))).toBe(true);
		expect(await store.fetchUsageReports()).toHaveLength(3);
	});

	test("hands a provider's lone usage report only to a credential its identity cannot contradict", async () => {
		// Bob's fetch succeeded and Alice's failed: the shared project must not give
		// Alice Bob's exhausted pool, and her header overlay must not land on his row.
		const projectId = "shared-project";
		const weekly = (used: number) => limit("google-vertex:weekly", used, { scope: { projectId } });
		// Lone reports stay usable when they share no identity field with the
		// credential, or match one Gemini copied verbatim into a limit scope.
		const { store } = offlineStore({
			reports: [
				report("google-vertex", { email: "bob@example.com", projectId }, [weekly(100)]),
				report("cursor", { email: "carol@example.com" }),
				report("zai", { currentTierId: "standard-tier" }, [
					limit("zai:pro", 20, { scope: { accountId: " account-dave " } }),
				]),
			],
		});
		const credential = (identity: { email?: string; accountId?: string; projectId?: string }) =>
			oauth({ access: `remote-access-${identity.email ?? "anonymous"}`, ...identity });
		const alice = credential({ email: "alice@example.com", projectId });
		expect(await store.getUsageReport("google-vertex", alice)).toBeNull();
		const bob = await store.getUsageReport("google-vertex", credential({ email: "bob@example.com", projectId }));
		expect(bob?.metadata?.email).toBe("bob@example.com");
		expect((await store.getUsageReport("cursor", credential({})))?.metadata?.email).toBe("carol@example.com");
		for (const dave of [{ email: "dave@example.com" }, { email: "dave@example.com", accountId: " account-dave " }]) {
			const gemini = await store.getUsageReport("zai", credential(dave));
			expect(gemini?.metadata?.currentTierId).toBe("standard-tier");
		}

		const aliceOverlay = report("google-vertex", { email: "alice@example.com", projectId }, [weekly(10)]);
		expect(store.ingestUsageReport("google-vertex", alice, aliceOverlay)).toBe(true);
		const sharedProjectRows = (await store.fetchUsageReports())
			?.filter(r => r.provider === "google-vertex")
			.map(r => [r.metadata?.email, requireLimit(r, "google-vertex:weekly").status])
			.toSorted();
		expect(sharedProjectRows).toEqual([
			["alice@example.com", "ok"],
			["bob@example.com", "exhausted"],
		]);
	});

	test("applies block upserts before broker acknowledgement and retains them when persistence is rejected", async () => {
		const futureBlock = Date.now() + 60_000;
		const laterBlock = futureBlock + 60_000;
		const client = offlineClient();
		vi.spyOn(client, "fetchSnapshot").mockReturnValue(parkedSnapshotFetch());
		const upsertPending = Promise.withResolvers<CredentialBlockResponse>();
		vi.spyOn(client, "upsertCredentialBlock").mockReturnValue(upsertPending.promise);
		const blocks = ["tier:fable", "shared"].map(blockScope => ({
			providerKey: "anthropic:oauth",
			blockScope,
			blockedUntilMs: futureBlock,
		}));
		const { store } = offlineStore({ client, initialSnapshot: snapshot([entry(7, oauth(), { blocks })]) });
		expect(store.getCredentialBlock(7, "anthropic:oauth", "tier:fable")).toBe(futureBlock);

		store.upsertCredentialBlock({
			credentialId: 7,
			providerKey: "anthropic:oauth",
			blockScope: "tier:fable",
			blockedUntilMs: laterBlock,
		});
		expect(store.getCredentialBlock(7, "anthropic:oauth", "tier:fable")).toBe(laterBlock);
		expect(store.getCredentialBlock(7, "anthropic:oauth", "shared")).toBe(futureBlock);
		upsertPending.reject(new Error("500 persistent credential block store unavailable"));
		await upsertPending.promise.catch(() => {});
		await Promise.resolve();
		expect(store.getCredentialBlock(7, "anthropic:oauth", "tier:fable")).toBe(laterBlock);
	});

	test("keeps an unacknowledged block across broker snapshots until the broker reports it", async () => {
		const blockedUntilMs = Date.now() + 60_000;
		const client = offlineClient();
		const row = entry(7, oauth());
		const block = { providerKey: "anthropic:oauth", blockScope: "", blockedUntilMs, updatedAtMs: Date.now() };
		let incoming = snapshot([row]);
		vi.spyOn(client, "fetchSnapshot")
			.mockReturnValueOnce(parkedSnapshotFetch())
			.mockImplementation(async () => ({ status: 200, generation: incoming.generation, snapshot: incoming }));
		vi.spyOn(client, "upsertCredentialBlock").mockRejectedValue(new Error("broker write unavailable"));
		const { store } = offlineStore({ client, initialSnapshot: incoming });

		store.upsertCredentialBlock({ credentialId: 7, ...block });
		await new Promise<void>(resolve => setImmediate(resolve));
		// The failed write never reached the broker, whose snapshot lacks the row.
		await store.refreshSnapshot();
		expect(store.getCredentialBlock(7, block.providerKey, "")).toBe(blockedUntilMs);

		// Once the broker reports the row it is authoritative, including a later
		// deletion by a sibling that redeemed a reset.
		incoming = snapshot([{ ...row, blocks: [block] }], 2);
		await store.refreshSnapshot();
		incoming = snapshot([row], 3);
		await store.refreshSnapshot();
		expect(store.getCredentialBlock(7, block.providerKey, "")).toBeUndefined();
	});

	test("retains the legacy Codex shared block from an older broker snapshot", () => {
		const blockedUntilMs = Date.now() + 60_000;
		const blocks = [{ providerKey: "openai-codex:oauth", blockScope: "shared", blockedUntilMs }];
		const { store } = offlineStore({
			initialSnapshot: snapshot([
				entry(7, oauth({ email: "codex@example.com" }), { provider: "openai-codex", blocks }),
			]),
		});
		expect(store.getCredentialBlock(7, "openai-codex:oauth", "shared")).toBe(blockedUntilMs);
	});

	test("ingestUsageReport overlays only the matching Anthropic report and getUsageReport returns the overlaid Fable row", async () => {
		const identityA = { accountId: "account-a", email: "a@example.com" };
		const identityB = { accountId: "account-b", email: "b@example.com" };
		const { store, fetchUsage } = offlineStore({
			reports: [
				report("anthropic", identityA, [
					limit("anthropic:5h", 42, { scope: { shared: true } }),
					limit("anthropic:7d", 84, { scope: { shared: true } }),
					limit("anthropic:7d:fable", 11),
					limit("anthropic:7d:opus", 12),
				]),
				report("anthropic", identityB, [limit("anthropic:7d:fable", 13)]),
			],
		});
		const credA = oauth({ access: "ax", ...identityA });
		const credB = oauth({ access: "bx", ...identityB });
		const overlay = report("anthropic", { ...identityA, headersUpdatedAt: 1_780_000_000_000 }, [
			limit("anthropic:7d:fable", 61, {
				window: { resetsAt: 1_780_617_600_000 },
				amount: { remainingFraction: 0.39 },
			}),
		]);
		expect(store.ingestUsageReport("anthropic", credA, overlay)).toBe(true);

		const reports = await store.fetchUsageReports();
		const reportA = reports?.find(r => r.metadata?.accountId === "account-a");
		const reportB = reports?.find(r => r.metadata?.accountId === "account-b");
		if (!reportA || !reportB) throw new Error("expected anthropic reports for both broker accounts");
		expect(reportA.metadata).toMatchObject({ email: "a@example.com", headersUpdatedAt: 1_780_000_000_000 });
		expect(reportA.limits.map(l => [l.id, l.amount.used])).toEqual(
			expect.arrayContaining([
				["anthropic:5h", 42],
				["anthropic:7d", 84],
				["anthropic:7d:opus", 12],
				["anthropic:7d:fable", 61],
			]),
		);
		expect(reportA.limits.filter(l => l.id === "anthropic:7d:fable")).toHaveLength(1);
		expect(requireLimit(reportA, "anthropic:7d:fable").window?.resetsAt).toBe(1_780_617_600_000);
		expect(reportB.metadata?.headersUpdatedAt).toBeUndefined();
		expect(requireLimit(reportB, "anthropic:7d:fable").amount.used).toBe(13);

		expect(requireLimit((await store.getUsageReport("anthropic", credA))!, "anthropic:7d:fable").amount.used).toBe(
			61,
		);
		expect(requireLimit((await store.getUsageReport("anthropic", credB))!, "anthropic:7d:fable").amount.used).toBe(
			13,
		);
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	});

	test("fetchUsageReports keeps a broker failure null even when a client overlay exists", async () => {
		const { store, fetchUsage } = offlineStore();
		fetchUsage.mockRejectedValue(new Error("broker offline"));
		const identity = { accountId: "account-a", email: "a@example.com" };
		const cred = oauth({ access: "ax", ...identity });
		const overlay = report("anthropic", { ...identity, headersUpdatedAt: 1_780_000_000_000 }, [
			limit("anthropic:7d:fable", 61),
		]);
		expect(store.ingestUsageReport("anthropic", cred, overlay)).toBe(true);

		expect(await store.fetchUsageReports()).toBeNull();
		expect(requireLimit((await store.getUsageReport("anthropic", cred))!, "anthropic:7d:fable").amount.used).toBe(61);
		expect(await store.fetchUsageReports()).toBeNull();
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	});

	/** Remote store that never syncs in the background, so broker-side rotations stay unseen. */
	async function unsyncedBrokerStore(client = brokerClient()) {
		const { store } = await brokerStore({ client, streamSnapshots: false, backgroundIdleMs: 0 });
		const [row] = store.listAuthCredentials("anthropic");
		if (!row) throw new Error("expected mirrored credential");
		const expectedData = serializeCredential("anthropic", row.credential)!.data;
		const disableIfMatches = vi.spyOn(client, "disableCredentialIfMatches");
		const disable = vi.spyOn(client, "disableCredential");
		const refreshSnapshot = vi.spyOn(store, "refreshSnapshot");
		return { store, id: row.id, expectedData, disableIfMatches, disable, refreshSnapshot };
	}

	test.each([
		["after the broker reloaded it", true],
		["underneath the broker's cached row", false],
	] as const)("the broker refuses to disable a row a peer rotated %s", async (_, reloadBroker) => {
		const { store, id, expectedData, disableIfMatches, disable, refreshSnapshot } = await unsyncedBrokerStore();
		const [row] = serverStore.listAuthCredentials("anthropic");
		if (row?.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const rotated = { ...row.credential, access: "server-access-rotated", expires: Date.now() + 3_600_000 };
		serverStore.updateAuthCredential(row.id, rotated);
		if (reloadBroker) await serverStorage.credentials.reload();

		// The client never saw the rotation, so its snapshot check passes.
		expect(store.tryDisableAuthCredentialIfMatches(id, expectedData, "refresh failed")).toBe(true);
		expect(await disableIfMatches.mock.results[0]!.value).toBe("mismatch");
		await refreshSnapshot.mock.results[0]!.value;

		expect(disable).not.toHaveBeenCalled();
		expect(serverStore.listAuthCredentials("anthropic").map(entry => entry.credential)).toEqual([
			expect.objectContaining({ access: "server-access-rotated" }),
		]);
		expect(store.listAuthCredentials("anthropic").map(entry => entry.credential)).toEqual([
			expect.objectContaining({ access: "server-access-rotated", refresh: REMOTE_REFRESH_SENTINEL }),
		]);
	});

	test("the broker disables a row still matching the client's snapshot", async () => {
		const { store, id, expectedData, disableIfMatches, disable, refreshSnapshot } = await unsyncedBrokerStore();

		expect(store.tryDisableAuthCredentialIfMatches(id, expectedData, "refresh failed")).toBe(true);
		expect(await disableIfMatches.mock.results[0]!.value).toBe("disabled");

		expect(disable).not.toHaveBeenCalled();
		expect(refreshSnapshot).not.toHaveBeenCalled();
		expect(serverStore.listAuthCredentials("anthropic")).toEqual([]);
		expect(store.listAuthCredentials("anthropic")).toEqual([]);
	});

	test("a broker without disable-if-matches falls back to the unconditional disable", async () => {
		const client = new AuthBrokerClient({
			url: handle.url,
			token,
			fetchImpl: Object.assign(
				(input: string | URL | Request, init?: RequestInit) => {
					const { pathname } = new URL(input instanceof Request ? input.url : input);
					if (!pathname.endsWith("/disable-if-matches")) return fetch(input, init);
					return Promise.resolve(Response.json({ error: `No route: POST ${pathname}` }, { status: 404 }));
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const { store, id, expectedData, disableIfMatches, disable } = await unsyncedBrokerStore(client);

		expect(store.tryDisableAuthCredentialIfMatches(id, expectedData, "refresh failed")).toBe(true);
		expect(await disableIfMatches.mock.results[0]!.value).toBe("disabled");

		expect(disable).toHaveBeenCalledWith(id, "refresh failed", undefined);
		expect(serverStore.listAuthCredentials("anthropic")).toEqual([]);
	});

	test("the awaited conditional disable leaves the row when the broker lacks the route", async () => {
		const client = new AuthBrokerClient({
			url: handle.url,
			token,
			fetchImpl: Object.assign(
				(input: string | URL | Request, init?: RequestInit) => {
					const { pathname } = new URL(input instanceof Request ? input.url : input);
					if (!pathname.endsWith("/disable-if-matches")) return fetch(input, init);
					return Promise.resolve(Response.json({ error: `No route: POST ${pathname}` }, { status: 404 }));
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const { store, id, expectedData, disable } = await unsyncedBrokerStore(client);

		expect(await store.tryDisableAuthCredentialIfMatchesAwaited(id, expectedData, "refresh failed")).toBe(false);

		expect(disable).not.toHaveBeenCalled();
		expect(serverStore.listAuthCredentials("anthropic")).toHaveLength(1);
		expect(store.listAuthCredentials("anthropic")).toHaveLength(1);
	});

	test("client AuthStorage.set forwards api_key login to the broker (replace semantics)", async () => {
		// A fresh login disables the pre-existing server-side key and replaces it.
		await serverStore.saveApiKey("kagi", "old-key");
		await serverStorage.credentials.reload();
		const { storage } = await brokerStorage();

		await storage.credentials.set("kagi", { type: "api_key", key: "new-key" });

		expect(serverStore.listAuthCredentials("kagi").map(row => row.credential)).toEqual([
			{ type: "api_key", key: "new-key" },
		]);
		// The client reflects the POST /v1/credential response without waiting for a snapshot tick.
		expect(storage.credentials.get("kagi")).toEqual({ type: "api_key", key: "new-key" });
	});

	test("snapshot with a login-sourced api_key passes client wire validation", async () => {
		// Regression: keys stored via /login carry `source: "login"`, which the client wire schema used to reject.
		await serverStorage.credentials.set("custom-host", { type: "api_key", key: "sk-custom", source: "login" });
		const result = await brokerClient().fetchSnapshot();
		if (result.status !== 200) throw new Error("expected snapshot");
		const entry = result.snapshot.credentials.find(candidate => candidate.provider === "custom-host");
		expect(entry?.credential).toEqual({ type: "api_key", key: "sk-custom", source: "login" });
	});

	test("client credentials.remove disables every broker-side credential for the provider (logout)", async () => {
		await serverStore.saveApiKey("kagi", "k1");
		await serverStore.saveOAuth("kagi", serverOAuth("oauth-access", { accountId: "acct-kagi" }));
		await serverStorage.credentials.reload();
		const { storage } = await brokerStorage();

		await storage.credentials.remove("kagi");

		expect(serverStore.listAuthCredentials("kagi")).toEqual([]);
		expect(storage.credentials.get("kagi")).toBeUndefined();
	});

	test.each(["", "tier:fable"])("scoped block deletion removes only the exact broker row (%s)", async blockScope => {
		const credentialId = serverStore.listAuthCredentials("anthropic")[0]!.id;
		const providerKey = "anthropic:oauth";
		const scopes = ["", "tier:fable", "model-account-policy:claude-test"];
		const kept = scopes.filter(scope => scope !== blockScope);
		const blockedUntilMs = Date.now() + 60_000;
		for (const scope of scopes) {
			serverStorage.blocks.upsert({ credentialId, providerKey, blockScope: scope, blockedUntilMs });
		}
		const { client, store } = await brokerStore({ streamSnapshots: false });
		const propagated = Promise.withResolvers<void>();
		const removeBlock = client.deleteCredentialBlock.bind(client);
		vi.spyOn(client, "deleteCredentialBlock").mockImplementation(async (...args) => {
			try {
				return await removeBlock(...args);
			} finally {
				propagated.resolve();
			}
		});
		const expectServerKeeps = () => {
			for (const scope of kept)
				expect(serverStore.getCredentialBlock(credentialId, providerKey, scope)).toBe(blockedUntilMs);
		};

		store.deleteCredentialBlock(credentialId, providerKey, blockScope);
		expect(store.getCredentialBlock(credentialId, providerKey, blockScope)).toBeUndefined();
		for (const scope of kept) expect(store.getCredentialBlock(credentialId, providerKey, scope)).toBe(blockedUntilMs);
		await propagated.promise;
		expect(serverStore.getCredentialBlock(credentialId, providerKey, blockScope)).toBeUndefined();
		expectServerKeeps();

		const updated = await brokerClient().fetchSnapshot();
		if (updated.status !== 200) throw new Error("expected snapshot");
		const remaining = updated.snapshot.credentials.find(e => e.id === credentialId)?.blocks?.map(b => b.blockScope);
		expect(remaining?.sort()).toEqual(kept.toSorted());

		const malformed = await fetch(`${handle.url}/v1/credential/${credentialId}/block`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ providerKey }),
		});
		expect(malformed.status).toBe(400);
		expectServerKeeps();
	});

	test("scoped deletion masks racing old snapshots without hiding newer blocks or failed deletes", async () => {
		const now = Date.now();
		const key = "anthropic:oauth";
		const globalBlock = { providerKey: key, blockScope: "", blockedUntilMs: now + 60_000, updatedAtMs: now };
		const scopedBlock = { ...globalBlock, blockScope: "tier:fable" };
		const row = entry(1, oauth());
		let incoming = snapshot([{ ...row, blocks: [globalBlock, scopedBlock] }]);
		const client = offlineClient();
		vi.spyOn(client, "fetchSnapshot")
			.mockReturnValueOnce(parkedSnapshotFetch())
			.mockImplementation(async () => ({ status: 200, generation: incoming.generation, snapshot: incoming }));
		const deletion = Promise.withResolvers<CredentialBlockResponse>();
		const deleteSpy = vi.spyOn(client, "deleteCredentialBlock").mockReturnValue(deletion.promise);
		const { store } = offlineStore({ client, initialSnapshot: incoming });
		const blockOf = (scope: string) => store.getCredentialBlock(1, key, scope);
		try {
			store.deleteCredentialBlock(1, key, "");
			await store.refreshSnapshot();
			expect([blockOf(""), blockOf("tier:fable")]).toEqual([undefined, globalBlock.blockedUntilMs]);

			deletion.resolve({ ok: true });
			await store.refreshSnapshot();
			expect(blockOf("")).toBeUndefined();

			incoming = snapshot([{ ...row, blocks: [{ ...globalBlock, updatedAtMs: now + 1 }, scopedBlock] }], 2);
			await store.refreshSnapshot();
			expect(blockOf("")).toBe(globalBlock.blockedUntilMs);

			deleteSpy.mockRejectedValueOnce(new Error("broker write unavailable"));
			store.deleteCredentialBlock(1, key, "");
			await new Promise<void>(resolve => setImmediate(resolve));
			await store.refreshSnapshot();
			expect([blockOf(""), blockOf("tier:fable")]).toEqual([globalBlock.blockedUntilMs, globalBlock.blockedUntilMs]);
		} finally {
			deletion.resolve({ ok: true });
		}
	});

	test.each([undefined, "anthropic"])(
		"invalidated broker usage flights serialize one fresh successor (%s)",
		async provider => {
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const stale = { ...report("anthropic", { accountId: "account-1" }), fetchedAt: 1 };
			const fresh = { ...stale, fetchedAt: 2 };
			let calls = 0;
			let active = 0;
			let peak = 0;
			const { client, store, fetchUsage } = offlineStore();
			fetchUsage.mockImplementation(async () => {
				calls += 1;
				active += 1;
				peak = Math.max(peak, active);
				try {
					if (calls !== 1) return { generatedAt: 2, reports: [fresh] };
					started.resolve();
					await release.promise;
					return { generatedAt: 1, reports: [stale] };
				} finally {
					active -= 1;
				}
			});
			vi.spyOn(client, "notifyUsageStale").mockResolvedValue({ ok: true });

			const initial = store.fetchUsageReports(undefined, provider);
			await started.promise;
			await store.invalidateUsageCache();
			const refreshed = store.fetchUsageReports(undefined, provider);
			await store.invalidateUsageCache();
			const peer = store.fetchUsageReports(undefined, provider);
			release.resolve();
			expect(await Promise.all([initial, refreshed, peer])).toEqual([[fresh], [fresh], [fresh]]);
			expect(calls).toBe(2);
			expect(peak).toBe(1);
		},
	);

	test("broker connection failure cooldown survives repeated usage invalidations", async () => {
		const { client, store, fetchUsage } = offlineStore();
		fetchUsage.mockRejectedValue(new Error("broker unavailable"));
		vi.spyOn(client, "notifyUsageStale").mockResolvedValue({ ok: true });
		expect(await store.fetchUsageReports()).toBeNull();
		for (let i = 0; i < 2; i++) {
			await store.invalidateUsageCache();
			expect(await store.fetchUsageReports()).toBeNull();
		}
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	});

	test("remote store cache invalidation notifies broker to invalidate server-side cache", async () => {
		const { store } = await brokerStore();
		const serverInvalidateSpy = vi.spyOn(serverStorage.usage, "invalidate");
		await store.invalidateUsageCache();
		expect(serverInvalidateSpy).toHaveBeenCalled();
	});

	test.each([undefined, "anthropic"])(
		"broker invalidation (%s) drops last-good usage while other providers' invalidation keeps it",
		async provider => {
			await freshenServerCredential();
			let calls = 0;
			const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
				calls += 1;
				if (calls > 1) return null;
				return report("anthropic", { accountId: "account-1", email: "a@example.com" }, [limit("anthropic:5h", 80)]);
			});
			const { storage } = await brokerStorage();
			const providers = async () => (await storage.usage.reports())?.map(r => r.provider);

			expect(await providers()).toEqual(["anthropic"]);
			await storage.usage.invalidate("openai-codex");
			expect(await providers()).toEqual(["anthropic"]);
			expect(fetchSpy).toHaveBeenCalledTimes(1);

			await storage.usage.invalidate(provider);
			expect(await storage.usage.reports()).toEqual([]);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
		},
	);

	test("broker returns an upgraded plan through a delayed serialized Codex refresh", async () => {
		const accountIds = ["account-free", "account-upgraded", "account-other"];
		const gates = new Map(
			accountIds.map(id => [id, { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }]),
		);
		const startedAccounts: string[] = [];
		const emailOf = (accountId: string) => `${accountId.slice("account-".length)}@example.com`;
		testUsageProviders = new Map([
			[
				"openai-codex",
				{
					id: "openai-codex",
					supports: params => params.provider === "openai-codex" && params.credential.type === "oauth",
					async fetchUsage(params) {
						const accountId = params.credential.accountId;
						if (!accountId) return null;
						const gate = gates.get(accountId);
						if (!gate) throw new Error(`unexpected account ${accountId}`);
						startedAccounts.push(accountId);
						gate.started.resolve();
						await gate.release.promise;
						return report(
							"openai-codex",
							{
								accountId,
								email: emailOf(accountId),
								planType: accountId === "account-upgraded" ? "pro" : "free",
							},
							[limit("openai-codex:7d", 0)],
						);
					},
				},
			],
		]);
		for (const accountId of accountIds) {
			await serverStore.upsertAuthCredential(
				"openai-codex",
				serverOAuth(`access-${accountId}`, {
					accountId,
					email: emailOf(accountId),
					expires: Date.now() + 3_600_000,
				}),
			);
		}
		await serverStorage.credentials.reload();
		const { storage } = await brokerStorage({ client: brokerClient(10_000) });
		try {
			await storage.usage.invalidate();
			const refresh = storage.usage.reports();
			for (const [index, accountId] of accountIds.entries()) {
				const gate = gates.get(accountId)!;
				await gate.started.promise;
				expect(startedAccounts).toEqual(accountIds.slice(0, index + 1));
				gate.release.resolve();
			}
			const reports = await refresh;
			expect(reports).toHaveLength(3);
			expect(reports?.find(r => r.metadata?.accountId === "account-upgraded")?.metadata?.planType).toBe("pro");
		} finally {
			for (const gate of gates.values()) gate.release.resolve();
		}
	});

	test.each([undefined, "openai-codex"])("sizes usage timeout before account-pool filtering (%s)", async provider => {
		vi.useFakeTimers();
		const credentials = Array.from({ length: 6 }, (_, index) =>
			entry(
				index + 1,
				oauth({ access: `access-${index}`, accountId: `account-${index}`, email: `${index}@example.com` }),
				{
					provider: "openai-codex",
				},
			),
		);
		const response = Promise.withResolvers<Response>();
		const snapshotResponse = Promise.withResolvers<Response>();
		let usageSignal: AbortSignal | undefined;
		const fetchImpl: typeof fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/snapshot") return snapshotResponse.promise;
				if (pathname !== "/v1/usage") throw new Error(`unexpected path ${pathname}`);
				if (init?.signal) usageSignal = init.signal;
				return response.promise;
			},
			{ preconnect: fetch.preconnect },
		);
		const client = new AuthBrokerClient({
			url: "http://broker.invalid",
			token: "unused",
			timeoutMs: 10_000,
			maxRetries: 0,
			fetchImpl,
		});
		const store = track(
			new RemoteAuthCredentialStore({
				client,
				streamSnapshots: false,
				accountPool: new Map([["openai-codex", new Set([credentials[0]!.identityKey!])]]),
				initialSnapshot: snapshot(credentials),
			}),
		);
		try {
			const usage = store.fetchUsageReports(undefined, provider);
			await Promise.resolve();
			const oneAccountBudget = AbortSignal.timeout(20_000);
			vi.advanceTimersByTime(20_001);
			await Promise.resolve();
			expect(oneAccountBudget.aborted).toBe(true);
			expect(usageSignal?.aborted).toBe(false);

			const usageReport = report("openai-codex", { accountId: "account-0", email: "0@example.com" });
			response.resolve(Response.json({ generatedAt: Date.now(), reports: [usageReport] }));
			expect(await usage).toHaveLength(1);
		} finally {
			store.close();
			snapshotResponse.resolve(new Response(null, { status: 304, headers: { ETag: '"1"' } }));
		}
	});

	test("account pool exposes only qualified usage reports for visible OAuth identities", async () => {
		const shared = { accountId: "account-shared", email: "shared@example.com" };
		const cred = (orgId: string) => oauth({ access: `access-${orgId}`, ...shared, orgId });
		const identity = (orgId: string) => `email:shared@example.com|org:${orgId}`;
		const { store } = offlineStore({
			reports: [
				report("anthropic", { ...shared, orgId: "org-team" }),
				report("anthropic", { ...shared, orgId: "org-max" }),
				report("anthropic"),
			],
			accountPool: new Map([["anthropic", new Set([identity("org-team")])]]),
			initialSnapshot: snapshot(
				["org-team", "org-max"].map((orgId, i) => entry(i + 1, cred(orgId), { identityKey: identity(orgId) })),
			),
		});
		expect(store.snapshot.credentials.map(e => e.identityKey)).toEqual([identity("org-team")]);
		expect((await store.fetchUsageReports())?.map(r => r.metadata?.orgId)).toEqual(["org-team"]);
		expect(await store.getUsageReport("anthropic", cred("org-max"))).toBeNull();
	});

	test("account pool hides unattributable usage even with a visible API key", async () => {
		const oauthReport = report("anthropic", { accountId: "oauth-account", email: "oauth@example.com" });
		const { store } = offlineStore({
			reports: [oauthReport, report("anthropic", { accountId: "api-key-account" })],
			accountPool: new Map([["anthropic", new Set(["email:oauth@example.com"])]]),
			initialSnapshot: snapshot([
				entry(1, oauth({ accountId: "oauth-account", email: "oauth@example.com" })),
				entry(2, { type: "api_key", key: "visible-api-key" }),
			]),
		});
		expect(await store.fetchUsageReports()).toEqual([oauthReport]);
	});

	test("allow-list pool drops usage for unlisted providers and keeps fully allowed ones", async () => {
		const openrouterReport = report("openrouter", {});
		const { store } = offlineStore({
			reports: [report("openai-codex", { accountId: "codex-account" }), openrouterReport],
			accountPool: new Map([
				["*", { accounts: new Set<string>(), apiKeys: false }],
				["openrouter", {}],
			]),
			initialSnapshot: snapshot([
				entry(1, oauth({ accountId: "codex-account" }), {
					provider: "openai-codex",
					identityKey: "account:codex-account",
				}),
				entry(2, { type: "api_key", key: "visible-api-key" }, { provider: "openrouter" }),
			]),
		});
		expect(store.listAuthCredentials().map(e => e.provider)).toEqual(["openrouter"]);
		expect(await store.fetchUsageReports()).toEqual([openrouterReport]);
	});

	test("usage report filter memoizes per (reports, snapshot) and invalidates when the snapshot changes", async () => {
		const matching = report("anthropic", { accountId: "oauth-account", email: "oauth@example.com" });
		const nonPooled = report("openai-codex", { accountId: "codex-account" });
		const { client, store, fetchUsage } = offlineStore({
			reports: [
				matching,
				report("anthropic", { accountId: "stranger-account", email: "stranger@example.com" }),
				nonPooled,
			],
			accountPool: new Map([["anthropic", new Set(["email:oauth@example.com"])]]),
			initialSnapshot: snapshot([entry(1, oauth({ accountId: "oauth-account", email: "oauth@example.com" }))]),
		});
		vi.spyOn(client, "disableCredential").mockResolvedValue({ ok: true });
		// Matching oauth report kept, unmatched pooled report dropped, non-pooled provider passed through.
		const first = await store.fetchUsageReports();
		expect(first).toEqual([matching, nonPooled]);
		// Same cached reports + same snapshot → same memoized array.
		expect(await store.fetchUsageReports()).toBe(first!);
		expect(fetchUsage).toHaveBeenCalledTimes(1);
		// Removing the credential replaces the snapshot; the matching report is no longer attributable.
		await store.deleteAuthCredential(1, "test");
		const third = await store.fetchUsageReports();
		expect(third).not.toBe(first!);
		expect(third).toEqual([nonPooled]);
	});

	test("tryDisableAuthCredentialIfMatches leaves a rotated row and disables a matching one", () => {
		const stale = oauth({ access: "stale-access", email: "a@example.com" });
		const rotated = { ...stale, access: "rotated-access" };
		const { client, store } = offlineStore({ initialSnapshot: snapshot([entry(1, rotated)]) });
		const disable = vi.spyOn(client, "disableCredentialIfMatches").mockResolvedValue("disabled");
		const expectedData = (credential: RemoteOAuthCredential) => serializeCredential("anthropic", credential)!.data;

		expect(store.tryDisableAuthCredentialIfMatches(1, expectedData(stale), "refresh failed")).toBe(false);
		expect(disable).not.toHaveBeenCalled();
		expect(store.listAuthCredentials("anthropic").map(row => row.id)).toEqual([1]);

		expect(store.tryDisableAuthCredentialIfMatches(1, expectedData(rotated), "refresh failed")).toBe(true);
		expect(disable).toHaveBeenCalledWith(1, expectedData(rotated), "refresh failed");
		expect(store.listAuthCredentials("anthropic")).toEqual([]);
	});

	test("rejects a refreshed credential whose identity leaves the account pool", async () => {
		const allowed = oauth({ access: "allowed-access", accountId: "account-allowed", email: "allowed@example.com" });
		const client = offlineClient();
		vi.spyOn(client, "refreshCredential").mockResolvedValue({
			entry: {
				id: 1,
				provider: "anthropic",
				credential: {
					...allowed,
					access: "excluded-access",
					accountId: "account-excluded",
					email: "excluded@example.com",
				},
				identityKey: "email:excluded@example.com",
			},
		});
		const { store } = offlineStore({
			client,
			accountPool: new Map([["anthropic", new Set(["email:allowed@example.com"])]]),
			initialSnapshot: snapshot([entry(1, allowed)]),
		});
		await expect(store.refreshOAuthCredential("anthropic", 1, allowed)).rejects.toThrow(
			"outside the configured account pool",
		);
		expect(store.snapshot.credentials).toEqual([]);
	});
});
