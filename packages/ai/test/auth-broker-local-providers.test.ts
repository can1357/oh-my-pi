import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, type AuthStorageOptions, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	AuthBrokerUnservedProviderError,
	HybridAuthCredentialStore,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { saveChatGPTRegistration, selectChatGPTRegistration } from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const TOKEN = "test-bearer";
const UNSERVED = "test-unserved-oauth";
const SOURCE = "auth-broker-local-providers-test";
const BROKER_OPTIONS = { bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true };
const LOGIN = { access: "access-1", refresh: "refresh-1", email: "me@x.io" };
const loginCallbacks = { onAuth: () => {}, onPrompt: async () => "", onProgress: () => {} };

describe("logins an auth broker stores but does not serve", () => {
	let temp: TempDir;
	let brokerDb: Database;
	let brokerStore: SqliteAuthCredentialStore;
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
	const openClient = async (local?: SqliteAuthCredentialStore, options?: AuthStorageOptions) => {
		const storage = new AuthStorage(
			new HybridAuthCredentialStore({ broker: await brokerClientStore(), local: local ?? (await openAgentDb()) }),
			options,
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
		brokerDb = new Database(":memory:");
		brokerStore = new SqliteAuthCredentialStore(brokerDb);
		brokerStorage = new AuthStorage(brokerStore);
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

	test.each(["openai-chatgpt", "google-ai-ultra"])(
		"isolates %s credential-id routes without touching tokens or blocks",
		async provider => {
			const credential = {
				type: "oauth" as const,
				access: "local-access",
				refresh: "local-renewal",
				expires: Date.now() + 3_600_000,
				clientId: "issued-client",
				issuer: "https://auth.openai.com",
				email: "person@example.com",
				subject: "person",
				idToken: "local-identity",
			};
			const [row] = await brokerStorage.credentials.upsert(provider, credential);
			const legacyDisabled = (
				await brokerStorage.credentials.upsert(provider, {
					...credential,
					clientId: "legacy-disabled-client",
					email: "legacy@example.com",
				})
			).find(entry => entry.credential.type === "oauth" && entry.credential.clientId === "legacy-disabled-client");
			if (!row || !legacyDisabled) throw new Error(`expected ${provider} credentials`);
			expect(legacyDisabled.id).not.toBe(row.id);
			// Old broker databases may retain disabled device-bound rows.
			brokerDb
				.query("UPDATE auth_credentials SET disabled_cause = ? WHERE id = ?")
				.run("legacy disabled", legacyDisabled.id);
			await brokerStorage.credentials.reload();
			expect(brokerStore.listAuthCredentials(provider).map(entry => entry.id)).toContain(row.id);
			const blockedUntilMs = Date.now() + 60_000;
			brokerStorage.blocks.upsert({
				credentialId: row.id,
				providerKey: `${provider}:oauth`,
				blockScope: "",
				blockedUntilMs,
			});
			brokerStorage.blocks.upsert({
				credentialId: row.id,
				providerKey: `${provider}:oauth`,
				blockScope: "secondary",
				blockedUntilMs,
			});
			const tokensBefore = brokerStore.listAllAuthCredentials(provider);
			const blocksBefore = brokerStorage.blocks.list([row.id]);
			const [unlisted] = await brokerStorage.credentials.upsert(UNSERVED, credential);
			if (!unlisted) throw new Error("expected unlisted credential");
			const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
			const visibleSnapshot = await client.fetchSnapshot();
			if (visibleSnapshot.status !== 200) throw new Error("broker returned no snapshot");
			expect(visibleSnapshot.snapshot.credentials.some(entry => entry.id === unlisted.id)).toBe(true);
			stopServing();
			await brokerStorage.credentials.upsert("test-generation-bump", { type: "api_key", key: "test-key" });
			const refresh = vi.spyOn(brokerStorage.oauth, "refresh");
			const disable = vi.spyOn(brokerStorage.credentials, "disable");
			const disableIfMatches = vi.spyOn(brokerStorage.credentials, "disableIfWireMatches");
			const upsertBlock = vi.spyOn(brokerStorage.blocks, "upsert");
			const deleteBlock = vi.spyOn(brokerStorage.blocks, "delete");
			const deleteBlocks = vi.spyOn(brokerStorage.blocks, "deleteAll");
			const snapshot = await client.fetchSnapshot();
			if (snapshot.status !== 200) throw new Error("broker returned no snapshot");
			expect(snapshot.snapshot.credentials.some(entry => entry.provider === provider)).toBe(false);
			expect(snapshot.snapshot.credentials.some(entry => entry.id === unlisted.id)).toBe(false);
			const request = (path: string, method: "POST" | "DELETE", body?: object) =>
				fetch(new URL(path, handle.url), {
					method,
					headers: {
						Authorization: `Bearer ${TOKEN}`,
						...(body ? { "Content-Type": "application/json" } : {}),
					},
					...(body ? { body: JSON.stringify(body) } : {}),
				});

			await expect(client.uploadCredential(provider, credential)).rejects.toThrow("must stay on this device");
			expect((await request("/v1/credential", "POST", { provider, credential })).status).toBe(400);
			expect((await request(`/v1/credential/${row.id}/refresh`, "POST")).status).toBe(404);
			expect((await request(`/v1/credential/${row.id}/disable`, "POST", { cause: "must not disable" })).status).toBe(
				404,
			);
			expect(
				(
					await request(`/v1/credential/${row.id}/disable-if-matches`, "POST", {
						cause: "must not disable",
						expectedData: "not evaluated",
					})
				).status,
			).toBe(404);
			expect(
				(
					await request(`/v1/credential/${row.id}/block`, "POST", {
						providerKey: `${provider}:oauth`,
						blockScope: "replacement",
						blockedUntilMs: Date.now() + 120_000,
					})
				).status,
			).toBe(404);
			expect(
				(
					await request(`/v1/credential/${row.id}/block`, "DELETE", {
						providerKey: `${provider}:oauth`,
						blockScope: "",
					})
				).status,
			).toBe(404);
			expect((await request(`/v1/credential/${row.id}/blocks`, "DELETE")).status).toBe(404);
			expect((await request(`/v1/credential/${legacyDisabled.id}/refresh`, "POST")).status).toBe(404);
			for (const id of [unlisted.id, 999999999]) {
				expect((await request(`/v1/credential/${id}/refresh`, "POST")).status).toBe(404);
				expect((await request(`/v1/credential/${id}/disable`, "POST", { cause: "not served" })).status).toBe(404);
				expect(
					(await request(`/v1/credential/${id}/disable-if-matches`, "POST", { expectedData: "not served" }))
						.status,
				).toBe(404);
				expect(
					(
						await request(`/v1/credential/${id}/block`, "POST", {
							providerKey: "test:oauth",
							blockScope: "",
							blockedUntilMs,
						})
					).status,
				).toBe(404);
				expect(
					(await request(`/v1/credential/${id}/block`, "DELETE", { providerKey: "test:oauth", blockScope: "" }))
						.status,
				).toBe(404);
				expect((await request(`/v1/credential/${id}/blocks`, "DELETE")).status).toBe(404);
			}
			expect(refresh).not.toHaveBeenCalled();
			expect(disable).not.toHaveBeenCalled();
			expect(disableIfMatches).not.toHaveBeenCalled();
			expect(upsertBlock).not.toHaveBeenCalled();
			expect(deleteBlock).not.toHaveBeenCalled();
			expect(deleteBlocks).not.toHaveBeenCalled();
			expect(await client.listDisabledCredentials()).toEqual([]);
			expect(await client.listDisabledCredentials(provider)).toEqual([]);
			expect(brokerStore.listAllAuthCredentials(provider)).toEqual(tokensBefore);
			expect(brokerStorage.blocks.list([row.id])).toEqual(blocksBefore);
		},
	);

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

	test("two SQLite-backed hybrid stores share a ChatGPT refresh lease without uploading its rotated token", async () => {
		const provider = "openai-chatgpt";
		const exchangeStarted = Promise.withResolvers<void>();
		const finishExchange = Promise.withResolvers<void>();
		const refreshToken = vi.fn(async (current: OAuthCredentials) => {
			exchangeStarted.resolve();
			await finishExchange.promise;
			return {
				...current,
				access: "chatgpt-access-2",
				refresh: "chatgpt-refresh-2",
				expires: Date.now() + 3_600_000,
			};
		});
		const credential = {
			type: "oauth" as const,
			access: "chatgpt-access-1",
			refresh: "chatgpt-refresh-1",
			expires: Date.now() - 60_000,
			clientId: "lease-client",
			issuer: "https://auth.openai.com",
			subject: "person",
		};
		const options: AuthStorageOptions = {
			refreshOAuthCredential: (_provider, _id, current) => refreshToken(current),
			refreshOAuthCredentialMints: true,
		};
		const leaderDb = await openAgentDb();
		const leader = await openClient(leaderDb, options);
		await leader.credentials.set(provider, [credential]);
		const peerDb = await openAgentDb();
		const peer = await openClient(peerDb, options);
		const contended = Promise.withResolvers<void>();
		const acquire = peerDb.tryAcquireCredentialRefreshLease.bind(peerDb);
		vi.spyOn(peerDb, "tryAcquireCredentialRefreshLease").mockImplementation((id, owner, expiresAtMs) => {
			const acquired = acquire(id, owner, expiresAtMs);
			if (!acquired) contended.resolve();
			return acquired;
		});
		const originalAgentDir = getAgentDir();
		setAgentDir(temp.path());
		try {
			await saveChatGPTRegistration(credential);
			await selectChatGPTRegistration(credential);
			const first = leader.keys.get(provider);
			await Promise.race([exchangeStarted.promise, first]);
			const second = peer.keys.get(provider);
			try {
				await Promise.race([contended.promise, second]);
			} finally {
				finishExchange.resolve();
			}
			expect(await Promise.all([first, second])).toEqual(["chatgpt-access-2", "chatgpt-access-2"]);
			expect(refreshToken).toHaveBeenCalledTimes(1);
			expect(await readAgentDb(provider)).toEqual([
				expect.objectContaining({ access: "chatgpt-access-2", refresh: "chatgpt-refresh-2" }),
			]);
			expect(brokerStorage.credentials.list(provider)).toEqual([]);
		} finally {
			finishExchange.resolve();
			setAgentDir(originalAgentDir);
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
	test("a fresh hybrid client keeps a session's original ChatGPT registration", async () => {
		const provider = "openai-chatgpt";
		const first = {
			type: "oauth" as const,
			access: "first-access",
			refresh: "first-refresh",
			expires: Date.now() + 3_600_000,
			clientId: "first",
			issuer: "https://auth.openai.com",
			subject: "person",
			email: "person@example.test",
		};
		const second = { ...first, clientId: "second", access: "second-access", refresh: "second-refresh" };
		const originalAgentDir = getAgentDir();
		setAgentDir(temp.path());
		try {
			const firstClient = await openClient();
			try {
				await firstClient.credentials.set(provider, [first, second]);
				await saveChatGPTRegistration(first);
				await saveChatGPTRegistration(second);
				await selectChatGPTRegistration(first);
				expect(await firstClient.keys.get(provider, "session")).toBe("first-access");
				await selectChatGPTRegistration(second);
			} finally {
				firstClient.close();
			}
			const nextClient = await openClient();
			try {
				expect(await nextClient.keys.get(provider, "session")).toBe("first-access");
				expect(await nextClient.keys.get(provider, "new-session")).toBe("second-access");
			} finally {
				nextClient.close();
			}
		} finally {
			setAgentDir(originalAgentDir);
		}
	});
});
