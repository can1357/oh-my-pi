import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	AuthStorage,
	type OAuthCredential,
	registerOAuthProvider,
	resolveCredentialIdentityKey,
	SqliteAuthCredentialStore,
	unregisterOAuthProviders,
} from "@oh-my-pi/pi-ai";
import {
	type AuthBrokerAccountPool,
	AuthBrokerClient,
	type AuthBrokerProviderPool,
	type AuthBrokerServerHandle,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";

const DISABLE_CAUSE =
	'oauth refresh failed: OAuthError: Anthropic token refresh request failed. url=https://api.anthropic.com/v1/oauth/token; body={"error": "invalid_grant", "error_description": "Refresh token expired"}';
const TOKEN = "disabled-creds-bearer";
const AUTHORIZED_AT_SOURCE = "authorized-at-test";

function mintOAuth(email?: string, tag = email): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${tag}`,
		refresh: `refresh-${tag}`,
		expires: Date.now() + 60_000,
		...(email ? { email, accountId: `account-${email}` } : {}),
	};
}

describe("disabled credential tombstones", () => {
	let temp: TempDir;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let handle: AuthBrokerServerHandle | undefined;
	let clientStorage: AuthStorage | undefined;

	/** Saves an OAuth row and disables it with `cause`, returning its id. */
	async function saveDisabled(provider: string, credential: OAuthCredential, cause = DISABLE_CAUSE): Promise<number> {
		await store.saveOAuth(provider, credential);
		const id = store.listAuthCredentials(provider).at(-1)!.id;
		await store.deleteAuthCredential(id, cause);
		return id;
	}

	/** A remote client of a broker serving `storage`. */
	async function connectClient(accountPool?: AuthBrokerAccountPool): Promise<AuthStorage> {
		handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true });
		clientStorage = new AuthStorage(
			new RemoteAuthCredentialStore({
				client: new AuthBrokerClient({ url: handle.url, token: TOKEN }),
				streamSnapshots: false,
				...(accountPool ? { accountPool } : {}),
			}),
		);
		await clientStorage.credentials.reload();
		return clientStorage;
	}

	beforeEach(async () => {
		temp = await TempDir.create("auth-disabled-creds-");
		store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
		storage = new AuthStorage(store);
		await storage.credentials.reload();
	});

	afterEach(async () => {
		unregisterOAuthProviders(AUTHORIZED_AT_SOURCE);
		clientStorage?.close();
		await handle?.close();
		clientStorage = undefined;
		handle = undefined;
		storage.close();
		await temp.remove();
	});

	test("tombstones list identity + cause + disabledAtMs, never token material, locally and via the broker", async () => {
		const id = await saveDisabled("anthropic", mintOAuth("dead@example.test"));
		await store.saveOAuth("openai-codex", mintOAuth("alive@example.test"));
		const tombstone = expect.objectContaining({
			id,
			provider: "anthropic",
			type: "oauth",
			email: "dead@example.test",
			accountId: "account-dead@example.test",
			cause: DISABLE_CAUSE,
			disabledAtMs: expect.any(Number),
		});

		const local = await storage.credentials.listDisabled();
		expect(local).toEqual([tombstone]);
		// Provider filter is exact; a provider with only active rows yields [].
		expect(await storage.credentials.listDisabled("anthropic")).toHaveLength(1);
		expect(await storage.credentials.listDisabled("openai-codex")).toEqual([]);

		const remote = await (await connectClient()).credentials.listDisabled("anthropic");
		expect(remote).toEqual([tombstone]);
		// Tombstones are display-only: no token bytes may leak through them.
		expect(JSON.stringify([local, remote])).not.toMatch(/access-dead|refresh-dead/);
	});

	test("recomputes a persisted pre-org tombstone key from its readable credential", async () => {
		const id = await saveDisabled("anthropic", { ...mintOAuth("user@example.test"), orgId: "org-team" });
		const db = new Database(temp.join("agent.db"));
		try {
			db.run("UPDATE auth_credentials SET identity_key = ? WHERE id = ?", ["email:user@example.test", id]);
		} finally {
			db.close();
		}

		const [summary] = await store.listDisabledCredentials("anthropic");
		expect(summary?.identityKey).toBe("email:user@example.test|org:org-team");
	});

	test("account pool filters disabled tombstones by provider and stored OAuth identity", async () => {
		const team = { ...mintOAuth("shared@example.test", "team"), orgId: "org-team" };
		const personal = { ...mintOAuth("shared@example.test", "personal"), orgId: "org-personal" };
		const teamKey = resolveCredentialIdentityKey("anthropic", team);
		if (!teamKey) throw new Error("Expected an org-scoped identity key");
		const teamId = await saveDisabled("anthropic", team);
		await saveDisabled("anthropic", personal);
		await saveDisabled("fireworks", mintOAuth("fireworks@example.test"));
		const accountPool: AuthBrokerAccountPool = new Map<string, ReadonlySet<string> | AuthBrokerProviderPool>([
			["*", { accounts: new Set<string>(), apiKeys: false }],
			["anthropic", new Set([teamKey])],
		]);
		const remote = await connectClient(accountPool);
		expect((await remote.credentials.listDisabled()).map(summary => summary.id)).toEqual([teamId]);
		expect(await remote.credentials.listDisabled("fireworks")).toEqual([]);
	});

	test("restricted account pool hides tombstones from a broker without identityKey", async () => {
		const fetchImpl: typeof fetch = Object.assign(
			async (input: string | URL | Request) => {
				if (new URL(String(input)).pathname === "/v1/credentials/disabled") {
					return Response.json({
						generatedAt: 1,
						disabled: [
							{
								id: 1,
								provider: "anthropic",
								type: "oauth",
								email: "old@example.test",
								cause: "oauth refresh failed",
							},
						],
					});
				}
				return new Response("not found", { status: 404 });
			},
			{ preconnect: fetch.preconnect },
		);
		const client = new AuthBrokerClient({ url: "http://broker.invalid", token: "unused", fetchImpl });
		const restricted = new RemoteAuthCredentialStore({
			client,
			streamSnapshots: false,
			accountPool: new Map([["anthropic", new Set(["email:old@example.test"])]]),
		});
		const open = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		try {
			expect(await open.listDisabledCredentials()).toHaveLength(1);
			expect(await restricted.listDisabledCredentials()).toEqual([]);
		} finally {
			restricted.close();
			open.close();
		}
	});

	test("sqlite disable returns false for missing or already-disabled rows without overwriting the tombstone", async () => {
		await store.saveOAuth("anthropic", mintOAuth("once@example.test"));
		const { id } = store.listAuthCredentials("anthropic")[0]!;
		expect(await store.deleteAuthCredential(id + 1, "missing")).toBe(false);
		expect(await store.deleteAuthCredential(id, "original cause")).toBe(true);
		expect(await store.deleteAuthCredential(id, "later cause")).toBe(false);
		expect((await store.listDisabledCredentials("anthropic"))[0]?.cause).toBe("original cause");
	});

	test("re-login to an identity-less MCP OAuth server purges its tombstone, never an identified one", async () => {
		const provider = "mcp_oauth:profile:default:https://mcp.example.test/mcp";
		await saveDisabled(provider, mintOAuth(undefined, "old"), "oauth refresh failed: Grant not found");
		// An identified tombstone under the same provider is a different account.
		await saveDisabled(provider, mintOAuth("other@example.test"), "oauth refresh failed: Grant not found");

		// Additive logins never purge an identity-less tombstone: a sibling identity-less
		// login (e.g. a second Devin browser login) is not its replacement.
		await store.saveOAuth(provider, mintOAuth(undefined, "sibling"));
		expect(await store.listDisabledCredentials(provider)).toHaveLength(2);

		// A full replacement (`/mcp reauth` → `credentials.set`) supersedes the identity-less tombstone.
		await storage.credentials.set(provider, mintOAuth(undefined, "new"));
		expect((await store.listDisabledCredentials(provider)).map(summary => summary.email)).toEqual([
			"other@example.test",
		]);
	});

	test("client maps a broker without the endpoint (404) to an empty list", async () => {
		const fetchImpl: typeof fetch = Object.assign(async () => new Response("not found", { status: 404 }), {
			preconnect: fetch.preconnect,
		});
		const client = new AuthBrokerClient({ url: "http://127.0.0.1:9", token: "unused", fetchImpl });
		expect(await client.listDisabledCredentials()).toEqual([]);
	});

	test("revalidateCredentials re-hydrates broker-side identity changes past a stale snapshot", async () => {
		// The client connected before this credential existed (e.g. a re-login swapped an
		// org-less row for an org-scoped one while a disk-cached snapshot was still fresh).
		const client = await connectClient();
		await store.saveOAuth("anthropic", { ...mintOAuth("late@example.test"), orgId: "org-late" });
		await client.credentials.revalidate();
		expect([client.credentials.all().anthropic].flat()).toContainEqual(
			expect.objectContaining({ type: "oauth", email: "late@example.test", orgId: "org-late" }),
		);
	});

	test("login records the interactive-login instant; refresh persists keep it while rotating tokens", async () => {
		const provider = "test-authorized-at-oauth";
		registerOAuthProvider({
			id: provider,
			name: "AuthorizedAt Test",
			sourceId: AUTHORIZED_AT_SOURCE,
			login: async () => ({ access: "access-initial", refresh: "refresh-initial", expires: Date.now() + 60_000 }),
		});
		const before = Date.now();
		await storage.oauth.login(provider, { onAuth: () => {}, onPrompt: async () => "" });
		const stored = store.listAuthCredentials(provider)[0]!;
		const authorizedAt = stored.credential.type === "oauth" ? stored.credential.authorizedAt : undefined;
		expect(authorizedAt).toBeGreaterThanOrEqual(before);
		expect(authorizedAt).toBeLessThanOrEqual(Date.now());

		// Refresh rotates tokens but must keep the login anchor; the rebuild in
		// refreshCredentialById previously dropped unknown fields.
		const refreshing = new AuthStorage(store, {
			refreshOAuthCredential: async () => ({
				access: "a2",
				refresh: "refresh-rotated",
				expires: Date.now() + 120_000,
			}),
		});
		try {
			await refreshing.credentials.reload();
			await refreshing.oauth.refresh(stored.id);
			expect(store.listAuthCredentials(provider)[0]?.credential).toMatchObject({
				refresh: "refresh-rotated",
				authorizedAt,
			});
		} finally {
			refreshing.close();
		}
	});
});
