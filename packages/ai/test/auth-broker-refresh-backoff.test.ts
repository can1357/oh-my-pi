import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import {
	type ApiKeyResolver,
	AuthStorage,
	type AuthStorageOptions,
	SqliteAuthCredentialStore,
	withAuth,
	withOAuthAccess,
} from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	AuthBrokerRefresher,
	type AuthBrokerServerHandle,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { buildGatewayApiKeyResolver } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER = "unit-broker-refresh-backoff";
const SOURCE = "auth-broker-refresh-backoff-test";
const TOKEN = "auth-broker-refresh-backoff-bearer";
const HOUR_MS = 60 * 60_000;
const BROKER_OPTIONS = { bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true };
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });
/** Asks `resolve` for a key after a provider failure with `status`. */
const resolveAfter = (resolve: ApiKeyResolver, status: number) =>
	resolve({ lastChance: false, error: httpError(`HTTP ${status}`, status) });

describe("auth broker OAuth refresh backoff", () => {
	let temp: TempDir;
	let store: SqliteAuthCredentialStore;
	let brokerStorage: AuthStorage;
	let handle: AuthBrokerServerHandle;
	let remote: RemoteAuthCredentialStore | undefined;
	let clientStorage: AuthStorage | undefined;
	let refreshCalls = 0;

	beforeEach(async () => {
		refreshCalls = 0;
		registerOAuthProvider({
			id: PROVIDER,
			name: "Broker Refresh Backoff Unit",
			sourceId: SOURCE,
			login: async () => ({ access: "login-access", refresh: "login-refresh", expires: Date.now() + HOUR_MS }),
			async refreshToken(credentials) {
				refreshCalls += 1;
				const n = refreshCalls;
				return { ...credentials, access: `access-${n}`, refresh: `refresh-${n}`, expires: Date.now() + HOUR_MS };
			},
			getApiKey: credentials => credentials.access,
		});
		temp = await TempDir.create("auth-broker-refresh-backoff-");
		store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
		await store.saveOAuth(PROVIDER, {
			access: "access-0",
			refresh: "refresh-0",
			expires: Date.now() + HOUR_MS,
			accountId: "broker-refresh-backoff-account",
		});
		brokerStorage = new AuthStorage(store);
		await brokerStorage.credentials.reload();
		handle = startAuthBroker({ storage: brokerStorage, ...BROKER_OPTIONS });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterOAuthProviders(SOURCE);
		clientStorage?.close();
		remote?.close();
		clientStorage = undefined;
		remote = undefined;
		await handle.close();
		brokerStorage.close();
		store.close();
		await temp.remove();
	});

	/** Has the broker mint once (as another client would) and returns the credential id. */
	async function brokerMint(): Promise<number> {
		const id = store.listAuthCredentials(PROVIDER)[0]!.id;
		await new AuthBrokerClient({ url: handle.url, token: TOKEN }).refreshCredential(id);
		return id;
	}

	/** A remote client process started from the broker's current snapshot. */
	async function connectClient(): Promise<AuthStorage> {
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected broker snapshot");
		remote = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot, streamSnapshots: false });
		clientStorage = new AuthStorage(remote);
		await clientStorage.credentials.reload();
		return clientStorage;
	}

	/** A local storage whose durable refresh is delegated. */
	async function delegatedStorage(refreshOAuthCredential: AuthStorageOptions["refreshOAuthCredential"]) {
		clientStorage = new AuthStorage(store, { refreshOAuthCredential });
		await clientStorage.credentials.reload();
		return clientStorage;
	}

	test("reuses a recent broker mint without extending its original cooldown", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		await brokerMint();
		expect(refreshCalls).toBe(1);

		clock.mockReturnValue(start + 299_000);
		const storage = await connectClient();
		const authError = httpError("401 invalid_api_key", 401);
		const bearersFor = async (sessionId: string) => {
			const bearers: string[] = [];
			await expect(
				withAuth(storage.keys.resolver(PROVIDER, { sessionId }), async key => {
					bearers.push(key);
					throw authError;
				}),
			).rejects.toBe(authError);
			return bearers;
		};
		expect(await bearersFor("late-recovery")).toEqual(["access-1"]);
		expect(refreshCalls).toBe(1);

		// The 60 s credential block has elapsed and the broker's original mint is older than
		// five minutes. A cached response received at t=4:59 must not restart the cooldown here.
		clock.mockReturnValue(start + 389_000);
		expect(await bearersFor("post-cooldown")).toEqual(["access-1", "access-2"]);
		expect(refreshCalls).toBe(2);
	});

	test("delegated durable refresh neither establishes a local mint cooldown nor claims recovery intent", async () => {
		const reasons: (string | undefined)[] = [];
		// A delegate may return its cached token only for explicit recovery.
		const storage = await delegatedStorage(async (_provider, _id, credential, _signal, reason) => {
			reasons.push(reason);
			const access = reason === "auth-recovery" ? credential.access : `${credential.access}+`;
			return { ...credential, access, expires: Date.now() + HOUR_MS };
		});
		const id = store.listAuthCredentials(PROVIDER)[0]!.id;
		await storage.oauth.refresh(id);
		const recovered = await storage.oauth.refresh(id, undefined, { reuseRecentMint: true });
		expect(reasons).toHaveLength(2);
		const recoveredAccess = recovered.credential.type === "oauth" ? recovered.credential.access : "";
		expect(await storage.keys.get(PROVIDER, "generic", { forceRefresh: true })).toBe(`${recoveredAccess}+`);
		expect(await storage.keys.get(PROVIDER, "generic", { forceRefresh: true })).toBe(`${recoveredAccess}++`);
	});

	test("only auth-recovery reuses the broker's recent mint; typed token-refresh replay and generic refresh mint", async () => {
		const id = await brokerMint();
		const storage = await connectClient();
		const recovered = await storage.oauth.refresh(id, undefined, { reason: "auth-recovery" });
		expect(recovered.credential).toMatchObject({ access: "access-1" });
		expect(refreshCalls).toBe(1);

		const attempted: string[] = [];
		const result = await withOAuthAccess(storage, PROVIDER, async access => {
			attempted.push(access.accessToken);
			if (access.accessToken === "access-1") {
				throw new OAuthError("token expired before request", { kind: "token-refresh" });
			}
			return access.accessToken;
		});
		expect(result).toBe("access-2");
		expect(attempted).toEqual(["access-1", "access-2"]);

		expect((await storage.oauth.refresh(id)).credential).toMatchObject({ access: "access-3" });
		expect(refreshCalls).toBe(3);
	});

	test("generic forced refresh mints while only a provider 401 opts into reuse", async () => {
		const storage = await connectClient();
		expect(await storage.keys.get(PROVIDER, "generic", { forceRefresh: true })).toBe("access-1");
		expect(await storage.keys.get(PROVIDER, "generic", { forceRefresh: true })).toBe("access-2");
		const resolve = storage.keys.resolver(PROVIDER, { sessionId: "generic" });
		expect(await resolveAfter(resolve, 500)).toMatchObject({ apiKey: "access-3" });
		expect(await resolveAfter(resolve, 401)).toMatchObject({ apiKey: "access-3" });
		expect(refreshCalls).toBe(3);
	});

	test("auth gateway reuses a recent mint only for provider 401 recovery", async () => {
		const model = { provider: PROVIDER, id: "gateway-model", api: "openai-responses", baseUrl: "http://gateway" };
		const resolve = buildGatewayApiKeyResolver(
			{ storage: brokerStorage },
			model as Model<Api>,
			"gateway",
			{ apiKey: "access-0" },
			new AbortController().signal,
			"openai",
			"peer",
		);
		expect(await resolveAfter(resolve, 401)).toMatchObject({ apiKey: "access-1" });
		expect(await resolveAfter(resolve, 401)).toMatchObject({ apiKey: "access-1" });
		expect(await resolveAfter(resolve, 500)).toMatchObject({ apiKey: "access-2" });
		expect(refreshCalls).toBe(2);
	});

	test("a client that missed a rotation gets the broker's current token instead of revoking it for everyone", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const storage = await connectClient();
		const id = await brokerMint();
		expect(refreshCalls).toBe(1);

		// Past the recent-mint window, so only the token the client names can tell the broker it is behind.
		clock.mockReturnValue(start + 10 * 60_000);
		const resolve = storage.keys.resolver(PROVIDER, { sessionId: "behind" });
		expect(await resolve({ lastChance: false, error: undefined })).toMatchObject({ apiKey: "access-0" });
		expect(await resolveAfter(resolve, 401)).toMatchObject({ apiKey: "access-1" });
		expect(refreshCalls).toBe(1);

		// The broker's own token was refused: now a new one is due.
		expect((await storage.oauth.refresh(id)).credential).toMatchObject({ access: "access-2" });
		expect(refreshCalls).toBe(2);
	});

	test("an invalidated-token error for a missed rotation keeps the broker's newer credential", async () => {
		const client = new AuthBrokerClient({ url: handle.url, token: TOKEN });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected broker snapshot");
		const disabledEvents: unknown[] = [];
		const disableIfMatches = vi.spyOn(client, "disableCredentialIfMatchesStrict");
		const disable = vi.spyOn(client, "disableCredential");
		remote = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot, streamSnapshots: false });
		clientStorage = new AuthStorage(remote, { onCredentialDisabled: event => void disabledEvents.push(event) });
		await clientStorage.credentials.reload();
		const storage = clientStorage;

		const id = await brokerMint();
		expect(refreshCalls).toBe(1);
		await storage.limits.rotate(PROVIDER, "invalidated-missed", {
			credentialId: id,
			apiKey: "access-0",
			error: new Error("Encountered invalidated oauth token for user, failing request"),
		});
		expect(disable).not.toHaveBeenCalled();
		expect(disableIfMatches).toHaveBeenCalledTimes(1);
		expect(await disableIfMatches.mock.results[0]!.value).toBe("mismatch");
		expect(disabledEvents).toEqual([]);
		expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({ access: "access-1" });
		expect(await storage.keys.get(PROVIDER, "immediate")).toBe("access-1");
		expect(refreshCalls).toBe(1);

		await storage.limits.rotate(PROVIDER, "invalidated-old-bearer", {
			credentialId: id,
			apiKey: "access-0",
			error: new Error("Encountered invalidated oauth token for user, failing request"),
		});
		expect(disable).not.toHaveBeenCalled();
		expect(disableIfMatches).toHaveBeenCalledTimes(1);
		expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({ access: "access-1" });
		expect(refreshCalls).toBe(1);
	});

	test("a stale client gets the broker's current token after missing two rotations", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const storage = await connectClient();
		const id = await brokerMint();
		if (!remote) throw new Error("expected remote store");
		await remote.refreshSnapshot();
		await storage.credentials.reload();
		await brokerMint();
		expect(refreshCalls).toBe(2);
		clock.mockReturnValue(start + 10 * 60_000);

		const recovered = await storage.oauth.accessById(PROVIDER, id, {
			forceRefresh: true,
			refreshReason: "auth-recovery",
			rejectedAccessToken: "access-0",
		});
		expect(recovered).toMatchObject({ accessToken: "access-2" });
		expect(refreshCalls).toBe(2);
	});

	test("an expiring broker successor is refreshed instead of returned", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const storage = await connectClient();
		await brokerMint();
		const resolve = storage.keys.resolver(PROVIDER, { sessionId: "skew" });
		expect(await resolve({ lastChance: false, error: undefined })).toMatchObject({ apiKey: "access-0" });
		clock.mockReturnValue(start + HOUR_MS - 30_000);
		expect(await resolveAfter(resolve, 401)).toMatchObject({ apiKey: "access-2" });
		expect(refreshCalls).toBe(2);
	});

	test("a request refused with an old token does not replace the one its process got meanwhile", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const storage = await connectClient();
		const id = await brokerMint();
		clock.mockReturnValue(start + 10 * 60_000);
		const refused = async (sessionId: string) => {
			const resolve = storage.keys.resolver(PROVIDER, { sessionId });
			const first = await resolve({ lastChance: false, error: undefined });
			expect(first).toMatchObject({ apiKey: "access-0" });
			return () => resolve({ lastChance: false, error: httpError("HTTP 401", 401), previousKey: "access-0" });
		};
		const [recoverOne, recoverTwo] = [await refused("one"), await refused("two")];
		expect(await recoverOne()).toMatchObject({ apiKey: "access-1" });
		expect(await recoverTwo()).toMatchObject({ apiKey: "access-1" });
		const byId = await storage.oauth.accessById(PROVIDER, id, {
			forceRefresh: true,
			refreshReason: "auth-recovery",
			rejectedAccessToken: "access-0",
		});
		expect(byId).toMatchObject({ accessToken: "access-1" });
		expect(refreshCalls).toBe(1);
	});

	test("rotating away from an old refused token keeps the newer one the client already holds", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const id = await brokerMint();
		const storage = await connectClient();
		clock.mockReturnValue(start + 10 * 60_000);
		const blockUpserts = vi.spyOn(AuthBrokerClient.prototype, "upsertCredentialBlock");
		for (const apiKey of ["access-0", JSON.stringify({ token: "access-0" })]) {
			await storage.limits.rotate(PROVIDER, "late", {
				credentialId: id,
				apiKey,
				error: httpError("HTTP 401", 401),
			});
		}
		expect(refreshCalls).toBe(1);
		const observed = await new AuthBrokerClient({ url: handle.url, token: TOKEN }).fetchSnapshot();
		if (observed.status !== 200) throw new Error("expected broker snapshot");
		expect(observed.snapshot.credentials.find(entry => entry.id === id)?.blocks ?? []).toEqual([]);
		expect(blockUpserts).not.toHaveBeenCalled();

		await storage.limits.rotate(PROVIDER, "late", {
			credentialId: id,
			apiKey: "access-1",
			error: httpError("HTTP 401", 401),
		});
		expect(refreshCalls).toBe(2);
	});

	test("clients that see the old token expire share the one refresh that replaced it", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const storage = await connectClient();
		clock.mockReturnValue(start + HOUR_MS - 30_000);
		await brokerMint();
		expect(await storage.keys.get(PROVIDER, "expiring")).toBe("access-1");
		expect(refreshCalls).toBe(1);
	});

	test("scheduled expiry refresh bypasses recent-mint reuse", async () => {
		await brokerMint();
		expect(refreshCalls).toBe(1);
		await new AuthBrokerRefresher({ storage: brokerStorage, refreshSkewMs: 2 * HOUR_MS }).tick();
		expect(refreshCalls).toBe(2);
	});
});
