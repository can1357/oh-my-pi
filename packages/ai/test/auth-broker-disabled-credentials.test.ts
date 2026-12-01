import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	AuthStorage,
	isAutoDisabledCredential,
	isUserRemovalCause,
	type OAuthCredential,
	registerOAuthProvider,
	SqliteAuthCredentialStore,
	unregisterOAuthProviders,
} from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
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
	async function connectClient(): Promise<AuthStorage> {
		handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true });
		clientStorage = new AuthStorage(
			new RemoteAuthCredentialStore({
				client: new AuthBrokerClient({ url: handle.url, token: TOKEN }),
				streamSnapshots: false,
			}),
		);
		await clientStorage.credentials.reload();
		return clientStorage;
	}

	beforeEach(async () => {
		temp = await TempDir.create("@auth-disabled-creds-");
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

	test("sqlite disable returns false for missing or already-disabled rows without overwriting the tombstone", async () => {
		await store.saveOAuth("anthropic", mintOAuth("once@example.test"));
		const { id } = store.listAuthCredentials("anthropic")[0]!;
		expect(await store.deleteAuthCredential(id + 1, "missing")).toBe(false);
		expect(await store.deleteAuthCredential(id, "original cause")).toBe(true);
		expect(await store.deleteAuthCredential(id, "later cause")).toBe(false);
		expect((await store.listDisabledCredentials("anthropic"))[0]?.cause).toBe("original cause");
	});

	test("each writer's teardown cause reads as the user's removal or a replacement, never as a failure", async () => {
		// If this regresses, a writer's cause and the tombstone matchers drift apart: a login the user removed
		// or a newer login replaced reads as one a failure disabled, and a turn waits for a login that never
		// comes back (or a removal stops ending that wait).
		// Each teardown runs on its own provider, which holds one OAuth login (the control stores none).
		const teardowns: Record<string, [provider: string, teardown: (provider: string) => Promise<unknown>]> = {
			"a failed refresh (control)": [
				"teardown-control",
				provider => saveDisabled(provider, mintOAuth(`dead@${provider}.test`)),
			],
			"credentials.remove": ["teardown-remove", provider => storage.credentials.remove(provider)],
			"credentials.removeById": [
				"teardown-remove-by-id",
				provider => storage.credentials.removeById(provider, store.listAuthCredentials(provider)[0]!.id),
			],
			"store.deleteProvider": ["teardown-delete-provider", provider => store.deleteProvider(provider)],
			"credentials.set with another login": [
				"teardown-replace",
				provider => storage.credentials.set(provider, [mintOAuth(`new@${provider}.test`)]),
			],
			"credentials.set with another login, through the broker": [
				"anthropic",
				async provider => {
					const client = await connectClient();
					await client.credentials.revalidate();
					await client.credentials.set(provider, [mintOAuth("new@anthropic.test")]);
				},
			],
		};
		const read: Record<string, Array<{ autoDisabled: boolean; userRemoval: boolean }>> = {};
		for (const [name, [provider, teardown]] of Object.entries(teardowns)) {
			if (provider !== "teardown-control") await store.saveOAuth(provider, mintOAuth(`old@${provider}.test`));
			await storage.credentials.reload();
			await teardown(provider);
			read[name] = (await storage.credentials.listDisabled(provider)).map(tombstone => ({
				autoDisabled: isAutoDisabledCredential(tombstone),
				userRemoval: isUserRemovalCause(tombstone.cause),
			}));
		}
		const removal = [{ autoDisabled: false, userRemoval: true }];
		const replacement = [{ autoDisabled: false, userRemoval: false }];
		expect(read).toEqual({
			"a failed refresh (control)": [{ autoDisabled: true, userRemoval: false }],
			"credentials.remove": removal,
			"credentials.removeById": removal,
			"store.deleteProvider": removal,
			"credentials.set with another login": replacement,
			"credentials.set with another login, through the broker": replacement,
		});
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
