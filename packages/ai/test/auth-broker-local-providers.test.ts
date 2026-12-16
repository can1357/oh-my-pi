import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	AuthBrokerUnservedProviderError,
	HybridAuthCredentialStore,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const TOKEN = "test-bearer";
const UNSERVED = "test-unserved-oauth";
const SOURCE = "auth-broker-local-providers-test";
const BROKER_OPTIONS = { bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true };
const LOGIN = { access: "access-1", refresh: "refresh-1", email: "me@x.io" };
const loginCallbacks = { onAuth: () => {}, onPrompt: async () => "", onProgress: () => {} };

describe("logins an auth broker stores but does not serve", () => {
	let temp: TempDir;
	let brokerStorage: AuthStorage;
	let handle: AuthBrokerServerHandle;

	/** Make the broker persist `UNSERVED` rows but leave them out of every snapshot, as a broker that pauses it does. */
	const stopServing = () => {
		const pool = brokerStorage.credentials;
		const snapshot = pool.snapshot.bind(pool);
		return vi.spyOn(pool, "snapshot").mockImplementation(() => {
			const served = snapshot();
			return { ...served, credentials: served.credentials.filter(entry => entry.provider !== UNSERVED) };
		});
	};

	const brokerClientStore = async () => {
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("broker returned no snapshot");
		return new RemoteAuthCredentialStore({ client, initialSnapshot: snapshot.snapshot, streamSnapshots: false });
	};

	const openAgentDb = (options?: { encrypt: false }) => SqliteAuthCredentialStore.open(temp.join("agent.db"), options);

	/** A client process: broker store plus this machine's agent.db, as discovery opens it. */
	const openClient = async (local?: SqliteAuthCredentialStore) => {
		const storage = new AuthStorage(
			new HybridAuthCredentialStore({ broker: await brokerClientStore(), local: local ?? (await openAgentDb()) }),
		);
		await storage.credentials.reload();
		return storage;
	};

	const readAgentDb = async (provider: string) => {
		const agentDb = await openAgentDb();
		try {
			return agentDb.listAuthCredentials(provider).map(row => row.credential);
		} finally {
			agentDb.close();
		}
	};

	const registerUnserved = (
		expiresIn: number,
		extra: { refreshToken?: (credentials: OAuthCredentials) => Promise<OAuthCredentials> } = {},
	) =>
		registerOAuthProvider({
			id: UNSERVED,
			name: "Unserved test login",
			sourceId: SOURCE,
			login: async () => ({ ...LOGIN, expires: Date.now() + expiresIn }),
			...extra,
		});

	beforeEach(async () => {
		temp = await TempDir.create("auth-broker-local-providers-");
		brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		handle = startAuthBroker({ storage: brokerStorage, ...BROKER_OPTIONS });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterOAuthProviders(SOURCE);
		await handle.close();
		brokerStorage.close();
		await temp.remove();
	});

	test("a device-bound login's usage is probed on this machine, not left to the broker", async () => {
		const usageUrls: string[] = [];
		const usageFetch = Object.assign(
			async (input: string | URL | Request) => {
				usageUrls.push(String(input));
				return Response.json({ remainingPercentage: 0 });
			},
			{ preconnect: fetch.preconnect },
		);
		const storage = new AuthStorage(
			new HybridAuthCredentialStore({ broker: await brokerClientStore(), local: await openAgentDb() }),
			{ usageFetch },
		);
		try {
			await storage.credentials.reload();
			const login = { type: "oauth" as const, ...LOGIN, accountId: "sub-1", expires: Date.now() + 3_600_000 };
			await storage.credentials.set("google-ai-ultra", [login]);

			const reports = await storage.usage.reports({ provider: "google-ai-ultra" });

			// The broker never sees this login; only a local probe can have produced the spent allowance.
			expect(usageUrls).toEqual(["https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota"]);
			expect(reports?.[0]?.limits.map(limit => limit.status)).toEqual(["exhausted"]);
		} finally {
			storage.close();
		}
	});

	test("a broker-only client fails the upload instead of reporting a login that vanishes", async () => {
		stopServing();
		const remote = await brokerClientStore();
		try {
			await expect(
				remote.upsertAuthCredential(UNSERVED, { type: "oauth", ...LOGIN, expires: Date.now() + 3_600_000 }),
			).rejects.toBeInstanceOf(AuthBrokerUnservedProviderError);
			expect(remote.listAuthCredentials(UNSERVED)).toEqual([]);
		} finally {
			remote.close();
		}
	});

	test("the login is kept in agent.db, survives a restart, and refreshes locally", async () => {
		const refreshToken = vi.fn(async (credentials: OAuthCredentials) => ({
			...credentials,
			access: "access-2",
			refresh: "refresh-2",
			expires: Date.now() + 3_600_000,
		}));
		// Already expired, so the first request after the restart must refresh.
		registerUnserved(-1, { refreshToken });
		await brokerStorage.credentials.set("anthropic", [{ type: "api_key", key: "sk-broker" }]);
		stopServing();

		const first = await openClient();
		await first.oauth.login(UNSERVED, loginCallbacks);
		first.close();

		const restarted = await openClient();
		try {
			expect(await restarted.keys.get(UNSERVED)).toBe("access-2");
			expect(refreshToken.mock.calls.map(([credential]) => credential.refresh)).toEqual([LOGIN.refresh]);
			expect(await restarted.keys.get("anthropic")).toBe("sk-broker");
		} finally {
			restarted.close();
		}
		expect(await readAgentDb(UNSERVED)).toEqual([
			expect.objectContaining({ type: "oauth", access: "access-2", refresh: "refresh-2", email: "me@x.io" }),
		]);
	});

	test("parallel clients keep a local login when the first client spends its refresh token", async () => {
		const spent = Promise.withResolvers<void>();
		const finishExchange = Promise.withResolvers<void>();
		let exchanged = false;
		registerUnserved(-60_000, {
			async refreshToken(current) {
				if (exchanged) throw new Error("HTTP 400 invalid_grant");
				exchanged = true;
				spent.resolve();
				await finishExchange.promise;
				return { ...current, access: "access-2", refresh: "refresh-2", expires: Date.now() + 3_600_000 };
			},
		});
		stopServing();
		const leader = await openClient();
		await leader.oauth.login(UNSERVED, loginCallbacks);
		const peerDb = await openAgentDb();
		const peer = await openClient(peerDb);
		// Hold the rotated token until the second client is waiting on the same row.
		const contended = Promise.withResolvers<void>();
		const acquire = peerDb.tryAcquireCredentialRefreshLease.bind(peerDb);
		vi.spyOn(peerDb, "tryAcquireCredentialRefreshLease").mockImplementation((id, owner, expiresAtMs) => {
			const acquired = acquire(id, owner, expiresAtMs);
			if (!acquired) contended.resolve();
			return acquired;
		});
		try {
			const first = leader.keys.get(UNSERVED);
			await Promise.race([spent.promise, first]);
			const second = peer.keys.get(UNSERVED);
			try {
				await Promise.race([contended.promise, second]);
			} finally {
				finishExchange.resolve();
			}
			expect(await Promise.all([first, second])).toEqual(["access-2", "access-2"]);
			expect(await readAgentDb(UNSERVED)).toEqual([
				expect.objectContaining({ access: "access-2", refresh: "refresh-2" }),
			]);
		} finally {
			leader.close();
			peer.close();
		}
	});

	test("a full snapshot hides broker rows for empty local routes and adopts a peer's next route", async () => {
		await brokerStorage.credentials.upsert("fixture-empty", { type: "api_key", key: "remote" });
		const writer = await openAgentDb({ encrypt: false });
		const device = "fixture-device";
		writer.markBrokerLocalProvider("fixture-empty");
		writer.markBrokerLocalProvider(device);
		await writer.saveApiKey(device, "local-device");
		const store = new HybridAuthCredentialStore({
			broker: await brokerClientStore(),
			local: await openAgentDb({ encrypt: false }),
		});
		try {
			const initial = store.listAuthCredentials();
			expect(initial.map(row => row.provider)).toEqual([device]);
			expect(initial[0]!.id).toBeLessThan(0);
			expect(store.listAuthCredentials("fixture-empty")).toEqual([]);

			writer.markBrokerLocalProvider("fixture-peer");
			await writer.saveApiKey("fixture-peer", "local-peer");
			expect(store.pollExternalChanges()).toBe(true);
			expect(store.listAuthCredentials().map(row => row.provider)).toEqual([device, "fixture-peer"]);
			expect(store.pollExternalChanges()).toBe(false);
		} finally {
			store.close();
			writer.close();
		}
	});

	test("logging out of the last local login sends the next login and refresh back to the broker", async () => {
		registerUnserved(-60_000, {
			refreshToken: async current => ({ ...current, access: "broker-access", expires: Date.now() + 3_600_000 }),
		});
		const serving = stopServing();
		const client = await openClient();
		try {
			await client.oauth.login(UNSERVED, loginCallbacks);
			await client.credentials.remove(UNSERVED);

			// The broker serves the provider again (e.g. it was upgraded).
			serving.mockRestore();
			await client.oauth.login(UNSERVED, loginCallbacks);
			expect(await client.keys.get(UNSERVED)).toBe("broker-access");
			expect(brokerStorage.credentials.list(UNSERVED).map(row => row.credential)).toEqual([
				expect.objectContaining({ access: "broker-access" }),
			]);
		} finally {
			client.close();
		}
		// Served, yet not from agent.db: the broker holds it.
		expect(await readAgentDb(UNSERVED)).toEqual([]);
	});

	test("propagates broker-host credential pauses to RemoteAuthCredentialStore and HybridAuthCredentialStore clients", async () => {
		await brokerStorage.credentials.set("anthropic", [
			{
				type: "oauth",
				access: "broker-token-a",
				refresh: "broker-refresh-a",
				expires: Date.now() + 3_600_000,
				email: "account-a@example.com",
				accountId: "acct-a",
			},
			{
				type: "oauth",
				access: "broker-token-b",
				refresh: "broker-refresh-b",
				expires: Date.now() + 3_600_000,
				email: "account-b@example.com",
				accountId: "acct-b",
			},
		]);
		const rowA = brokerStorage.credentials
			.snapshot()
			.credentials.find(
				entry => entry.credential.type === "oauth" && entry.credential.email === "account-a@example.com",
			)!;
		brokerStorage.pauses.set({
			credentialId: rowA.id,
			startsAtMs: 0,
			untilMs: null,
			reason: "paused on broker host",
		});

		const client = await openClient();
		try {
			// Both credentials remain present for usage probing and token refresh, while row A carries its pause.
			expect(client.credentials.list("anthropic")).toHaveLength(2);
			expect(client.pauses.get(rowA.id)).toMatchObject({
				credentialId: rowA.id,
				reason: "paused on broker host",
			});
			expect(client.pauses.list().map(pause => pause.credentialId)).toContain(rowA.id);

			// Routing skips the broker-paused account and serves the unpaused sibling.
			for (let i = 0; i < 6; i += 1) {
				expect(await client.keys.get("anthropic", `broker-sess-${i}`)).toBe("broker-token-b");
			}
		} finally {
			client.close();
		}

		// Clearing the pause on the broker host removes it from subsequent snapshots.
		brokerStorage.pauses.clear(rowA.id);
		const resumedClient = await openClient();
		try {
			expect(resumedClient.pauses.get(rowA.id)).toBeUndefined();
		} finally {
			resumedClient.close();
		}
	});
});
