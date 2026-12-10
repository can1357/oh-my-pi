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
	const openClient = async () => {
		const storage = new AuthStorage(
			new HybridAuthCredentialStore({ broker: await brokerClientStore(), local: await openAgentDb() }),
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
		temp = await TempDir.create("@auth-broker-local-providers-");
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

	test("keeps ChatGPT subscription tokens out of broker uploads, snapshots and refresh replies", async () => {
		const provider = "openai-chatgpt";
		const credential = {
			type: "oauth" as const,
			access: "local-access",
			refresh: "local-renewal",
			expires: Date.now() + 3_600_000,
			clientId: "issued-client",
			issuer: "https://auth.openai.com",
			subject: "person",
			idToken: "local-identity",
		};
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		await expect(client.uploadCredential(provider, credential)).rejects.toThrow("must stay on this device");
		const [row] = await brokerStorage.credentials.upsert(provider, credential);
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("broker returned no snapshot");
		expect(snapshot.snapshot.credentials.some(entry => entry.provider === provider)).toBe(false);
		const reply = await fetch(new URL(`/v1/credential/${row!.id}/refresh`, handle.url), {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		expect(reply.status).toBe(404);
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
			expect(refreshToken.mock.calls).toEqual([[expect.objectContaining({ refresh: "refresh-1" })]]);
			expect(await restarted.keys.get("anthropic")).toBe("sk-broker");
		} finally {
			restarted.close();
		}
		expect(await readAgentDb(UNSERVED)).toEqual([
			expect.objectContaining({ type: "oauth", access: "access-2", refresh: "refresh-2", email: "me@x.io" }),
		]);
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

	test("logging out of the last local login sends the next login back to the broker", async () => {
		registerUnserved(3_600_000);
		const serving = stopServing();
		const client = await openClient();
		try {
			await client.oauth.login(UNSERVED, loginCallbacks);
			await client.credentials.remove(UNSERVED);

			// The broker serves the provider again (e.g. it was upgraded).
			serving.mockRestore();
			await client.oauth.login(UNSERVED, loginCallbacks);
			expect(client.credentials.list(UNSERVED)).toHaveLength(1);
		} finally {
			client.close();
		}
		// Served, yet not from agent.db: the broker holds it.
		expect(await readAgentDb(UNSERVED)).toEqual([]);
	});
});
