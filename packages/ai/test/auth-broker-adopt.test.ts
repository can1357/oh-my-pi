import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, type AuthBrokerServerHandle, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER = "unit-broker-adopt";
const SOURCE = "auth-broker-adopt-test";
const TOKEN = "auth-broker-adopt-bearer";
const HOUR_MS = 60 * 60_000;

describe("auth broker adopt", () => {
	let temp: TempDir;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let handle: AuthBrokerServerHandle;
	let client: AuthBrokerClient;
	let refreshCalls = 0;
	let refreshError: string | undefined;
	let refreshGate: Promise<void> | undefined;

	const login = {
		type: "oauth" as const,
		access: "access-0",
		refresh: "refresh-0",
		expires: Date.now() + HOUR_MS,
	};
	const request = { provider: PROVIDER, credential: login, sourceLease: { credentialId: 1, owner: "source" } };
	const storedTokens = () =>
		store
			.listAuthCredentials(PROVIDER)
			.map(row => (row.credential.type === "oauth" ? row.credential.refresh : undefined));

	async function startBroker(): Promise<void> {
		store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
		storage = new AuthStorage(store);
		await storage.credentials.reload();
		handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true });
		client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
	}

	async function stopBroker(): Promise<void> {
		await handle.close();
		storage.close();
		store.close();
	}

	beforeEach(async () => {
		refreshCalls = 0;
		refreshError = undefined;
		refreshGate = undefined;
		registerOAuthProvider({
			id: PROVIDER,
			name: "Broker Adopt Unit",
			sourceId: SOURCE,
			login: async () => login,
			async refreshToken(credentials) {
				refreshCalls += 1;
				const n = refreshCalls;
				await refreshGate;
				if (refreshError !== undefined) throw new Error(refreshError);
				return { ...credentials, access: `access-${n}`, refresh: `refresh-${n}`, expires: Date.now() + HOUR_MS };
			},
		});
		temp = await TempDir.create("auth-broker-adopt-");
		await startBroker();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterOAuthProviders(SOURCE);
		await stopBroker();
		await temp.remove();
	});

	test("answers adopted again after a restart without another refresh", async () => {
		expect((await client.adoptCredential(request)).outcome).toBe("adopted");
		await stopBroker();
		await startBroker();
		expect((await client.adoptCredential(request)).outcome).toBe("adopted");
		expect(refreshCalls).toBe(1);
		expect(storedTokens()).toEqual(["refresh-1"]);
	});

	test("a request repeated while the refresh runs joins it", async () => {
		const gate = Promise.withResolvers<void>();
		refreshGate = gate.promise;
		const { provider, credential, sourceLease } = request;
		const first = storage.oauth.adopt(provider, credential, sourceLease);
		const second = storage.oauth.adopt(provider, credential, sourceLease);
		gate.resolve();
		expect([(await first).outcome, (await second).outcome]).toEqual(["adopted", "adopted"]);
		expect(refreshCalls).toBe(1);
		expect(storedTokens()).toEqual(["refresh-1"]);
	});

	test("takes up an unrefreshed copy left by an adoption that was cut short", async () => {
		await storage.credentials.upsert(PROVIDER, login);
		expect((await client.adoptCredential(request)).outcome).toBe("adopted");
		expect(storedTokens()).toEqual(["refresh-1"]);
	});

	test("can adopt a login after an earlier attempt failed", async () => {
		refreshError = "provider unavailable";
		expect(await client.adoptCredential(request)).toEqual({ outcome: "failed", reason: "provider unavailable" });
		expect(storedTokens()).toEqual([]);
		refreshError = undefined;
		expect((await client.adoptCredential(request)).outcome).toBe("adopted");
		expect(storedTokens()).toEqual(["refresh-2"]);
	});

	test("a failed repeat of an undecided adoption leaves no copy behind", async () => {
		vi.spyOn(store, "tryAcquireCredentialRefreshLease").mockImplementationOnce(() => {
			throw new Error("store is closing");
		});
		await expect(client.adoptCredential(request)).rejects.toMatchObject({ status: 500 });
		expect(storedTokens()).toEqual(["refresh-0"]);

		refreshError = "provider unavailable";
		expect((await client.adoptCredential(request)).outcome).toBe("failed");
		expect(storedTokens()).toEqual([]);
	});

	test("keeps the copy while an earlier broker process may still save its new token", async () => {
		vi.spyOn(store, "tryAcquireCredentialRefreshLease").mockImplementationOnce(() => {
			throw new Error("store is closing");
		});
		await expect(client.adoptCredential(request)).rejects.toMatchObject({ status: 500 });
		const [row] = store.listAuthCredentials(PROVIDER);
		store.tryAcquireCredentialRefreshLease(row!.id, "earlier-broker", Date.now() - 1_000);

		refreshError = "invalid_grant: refresh token already used";
		await expect(client.adoptCredential(request)).rejects.toMatchObject({ status: 500 });
		expect(storedTokens()).toEqual(["refresh-0"]);

		// The earlier process saves after all, and the source's next request learns of it.
		store.updateAuthCredential(row!.id, { ...login, access: "access-late", refresh: "refresh-late" });
		expect((await client.adoptCredential(request)).outcome).toBe("adopted");
	});

	test("does not spend the token when the adoption cannot be recorded", async () => {
		vi.spyOn(store, "setCache").mockImplementation(() => {});
		await expect(client.adoptCredential(request)).rejects.toMatchObject({ status: 500 });
		expect(refreshCalls).toBe(0);
		expect(storedTokens()).toEqual([]);
	});

	test("keeps the broker's API key instead of replacing it", async () => {
		await storage.credentials.upsert(PROVIDER, { type: "api_key", key: "sk-broker" });
		expect((await client.adoptCredential(request)).outcome).toBe("held");
		expect(refreshCalls).toBe(0);
		expect(store.listAuthCredentials(PROVIDER).map(row => row.credential)).toMatchObject([{ key: "sk-broker" }]);
	});

	test("does not bring back an adopted login that was logged out on the broker", async () => {
		await client.adoptCredential(request);
		await storage.credentials.remove(PROVIDER);
		refreshError = "invalid_grant: refresh token already used";
		expect((await client.adoptCredential(request)).outcome).toBe("rejected");
		expect(storedTokens()).toEqual([]);
	});

	test("tells the caller to update a broker without the route", async () => {
		const old = new AuthBrokerClient({
			url: "http://old-broker",
			token: TOKEN,
			fetchImpl: Object.assign(
				async () => Response.json({ error: "No route: POST /v1/credential/adopt" }, { status: 404 }),
				{ preconnect: fetch.preconnect },
			),
		});
		await expect(old.adoptCredential(request)).rejects.toThrow("too old to take over logins");
	});
});
