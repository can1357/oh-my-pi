import { expect, it } from "bun:test";
import {
	type AuthCredential,
	AuthStorage,
	MANUAL_DISABLED_CAUSE,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import {
	AuthTransferError,
	exportAuthCredentials,
	importAuthCredentials,
	parseAuthExport,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import { listLogoutAccounts, logoutCredential } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/logout";
import { toggleAuthAccount } from "@oh-my-pi/pi-coding-agent/session/auth-account-toggle";
import { providerStoredOnThisMachine } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

const apiKey: AuthCredential = { type: "api_key", key: "test-laptop-key" };
const login: OAuthCredential = {
	type: "oauth",
	access: "test-access",
	refresh: "test-refresh",
	expires: 1_900_000_000_000,
	email: "dev@example.com",
	accountId: "acct-1",
};
const other = { ...login, email: "other@example.com", accountId: "acct-2" };

it.each([[false], [true]])(
	"round-trips refreshable credentials and replaces matching accounts (seeded: %s)",
	async seeded => {
		using dir = TempDir.createSync("omp-auth-transfer-");
		const laptop = await SqliteAuthCredentialStore.open(dir.join("laptop.db"));
		const cloud = await SqliteAuthCredentialStore.open(dir.join("cloud.db"));
		try {
			await laptop.upsertAuthCredential("openai", apiKey);
			await laptop.upsertAuthCredential("anthropic", login);
			if (seeded) {
				await cloud.upsertAuthCredential("openai", { type: "api_key", key: "old-key" });
				await cloud.upsertAuthCredential("anthropic", {
					...login,
					access: "stale-access",
					refresh: "stale-refresh",
				});
				await cloud.upsertAuthCredential("anthropic", other);
			}
			const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(laptop)));
			expect((await importAuthCredentials(cloud, doc)).imported).toBe(2);
			const stored = (provider: string) => cloud.listAuthCredentials(provider).map(row => row.credential);
			expect(stored("openai")).toEqual([apiKey]);
			expect(stored("anthropic")).toEqual(seeded ? expect.arrayContaining([login, other]) : [login]);
			expect(stored("anthropic")).toHaveLength(seeded ? 2 : 1);
		} finally {
			laptop.close();
			cloud.close();
		}
	},
);

it("rejects a credential with a broker-owned refresh token", () => {
	const doc = JSON.stringify({
		version: 1,
		credentials: [{ provider: "anthropic", credential: { ...login, refresh: "__remote__" } }],
	});
	expect(() => parseAuthExport(doc)).toThrow(AuthTransferError);
	expect(() => parseAuthExport(doc)).toThrow(/credentials\[0\] \(anthropic\).*refresh token/);
});

it("disables one OAuth account by selector and enables it again with its stored login", async () => {
	using dir = TempDir.createSync("omp-auth-toggle-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	const livePool = new AuthStorage(await SqliteAuthCredentialStore.open(dir.join("agent.db")));
	try {
		await store.upsertAuthCredential("anthropic", login);
		await store.upsertAuthCredential("anthropic", other);
		await livePool.credentials.reload();
		const active = () => livePool.credentials.list("anthropic").map(row => row.credential);

		// "dev" is a unique email prefix: only that account leaves the pool.
		expect((await toggleAuthAccount(store, "disable", "anthropic", "dev")).changed).toBe(true);
		await livePool.credentials.poll();
		expect(active()).toEqual([other]);
		expect((await store.listDisabledCredentials("anthropic")).map(row => [row.email, row.cause])).toEqual([
			["dev@example.com", "manual"],
		]);

		// Position 1 now names the only manually disabled account; enabling restores the same tokens.
		expect((await toggleAuthAccount(store, "enable", "anthropic", "1")).changed).toBe(true);
		await livePool.credentials.poll();
		expect(active()).toEqual(expect.arrayContaining([login, other]));
		expect(await store.listDisabledCredentials("anthropic")).toEqual([]);
	} finally {
		livePool.close();
		store.close();
	}
});

it("keeps an account active while another process is exchanging its refresh token", async () => {
	using dir = TempDir.createSync("omp-auth-toggle-lease-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	const peer = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	try {
		const [row] = await peer.upsertAuthCredential("anthropic", login);
		const id = row!.id;
		expect(peer.tryAcquireCredentialRefreshLease(id, "refresher", Date.now() + 60_000)).toBe(true);
		const deferred = await toggleAuthAccount(store, "disable", "anthropic", login.email);
		expect(deferred.changed).toBe(false);
		expect(deferred.message).toContain("refreshing its login");
		expect(peer.renewCredentialRefreshLease(id, "refresher", Date.now() - 1)).toBe(true);
		expect(store.getCredentialRefreshLeaseExpiresAt(id)).toBeUndefined();
		expect(store.disableAuthCredentialManually(id)).toBe("refreshing");
		const rotated = { ...login, refresh: "rotated-refresh-token" };
		peer.updateAuthCredential(id, rotated);
		peer.releaseCredentialRefreshLease(id, "refresher");
		expect((await toggleAuthAccount(store, "disable", "anthropic", login.email)).changed).toBe(true);
		expect((await toggleAuthAccount(store, "enable", "anthropic", login.email)).changed).toBe(true);
		expect(store.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([rotated]);
	} finally {
		peer.close();
		store.close();
	}
});

it("leaves the pool unchanged for an ambiguous selector and never enables an automatically disabled account", async () => {
	using dir = TempDir.createSync("omp-auth-toggle-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	try {
		await store.upsertAuthCredential("anthropic", login);
		const [first, second] = await store.upsertAuthCredential("anthropic", other);
		// "acct-" prefixes both account ids, so it names no single account.
		const ambiguous = await toggleAuthAccount(store, "disable", "anthropic", "acct-");
		expect(ambiguous.changed).toBe(false);
		expect(ambiguous.message).toContain("dev@example.com");
		expect(ambiguous.message).toContain("other@example.com");
		expect(store.listAuthCredentials("anthropic")).toHaveLength(2);

		// A revoked token needs a new login: enable does not list or restore it.
		await store.deleteAuthCredential(first!.id, "oauth refresh failed: invalid_grant");
		expect(store.enableAuthCredential(first!.id)).toBe(false);
		expect((await toggleAuthAccount(store, "enable", "anthropic", "dev")).changed).toBe(false);
		expect(store.listAuthCredentials("anthropic").map(row => row.id)).toEqual([second!.id]);
	} finally {
		store.close();
	}
});

it.each([{ projectId: "project-1" }, { enterpriseUrl: "https://example.org" }])(
	"lists and selects an OAuth login by its only identity %o before and after parking",
	async identity => {
		const store = await SqliteAuthCredentialStore.open(":memory:");
		try {
			const value = Object.values(identity)[0]!;
			await store.upsertAuthCredential("custom", { ...login, email: undefined, accountId: undefined, ...identity });
			for (const action of ["disable", "enable"] as const) {
				expect((await toggleAuthAccount(store, action, "custom")).message).toContain(value);
				expect((await toggleAuthAccount(store, action, "custom", value)).changed).toBe(true);
			}
		} finally {
			store.close();
		}
	},
);

it("keeps a parked Copilot login restorable after automatic invalidation of the active pool", async () => {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	const auth = new AuthStorage(store);
	try {
		const provider = "github-copilot";
		await store.upsertAuthCredential(provider, login);
		await store.upsertAuthCredential(provider, other);
		expect((await toggleAuthAccount(store, "disable", provider, login.email)).changed).toBe(true);
		await auth.credentials.reload();
		expect(auth.credentials.list(provider)).toHaveLength(1);
		await auth.credentials.remove(provider, "authentication failed");
		expect(store.listAuthCredentials(provider)).toEqual([]);
		expect((await toggleAuthAccount(store, "enable", provider, login.email)).changed).toBe(true);
		expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([login]);
	} finally {
		auth.close();
	}
});

it("lists and logs out a parked login without enabling it or restoring a revoked sibling", async () => {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	const authStorage = new AuthStorage(store);
	try {
		const provider = "anthropic";
		const [row] = await store.upsertAuthCredential(provider, login);
		expect(store.disableAuthCredentialManually(row!.id)).toBe("disabled");
		const [sibling] = await store.upsertAuthCredential(provider, other);
		await store.deleteAuthCredential(sibling!.id, "revoked");
		const session = {
			modelRegistry: { authStorage, refreshProvider: async () => {} },
			sessionId: "test",
			refreshScopedModels: async () => {},
		};
		const accounts = await listLogoutAccounts(authStorage, provider, session.sessionId);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.label).toContain(login.email!);
		expect(authStorage.credentials.list(provider)).toEqual([]);
		expect((await logoutCredential(session, provider, row!.id)).removed).toBe(true);
		expect(await listLogoutAccounts(authStorage, provider, session.sessionId)).toEqual([]);
		expect(store.enableAuthCredential(row!.id)).toBe(false);
		expect((await store.listDisabledCredentials(provider)).find(item => item.id === sibling!.id)?.cause).toBe(
			"revoked",
		);
	} finally {
		authStorage.close();
	}
});

it("logs out a manually disabled account with its provider, so enable cannot restore it", async () => {
	using dir = TempDir.createSync("omp-auth-toggle-logout-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	try {
		await store.upsertAuthCredential("anthropic", login);
		await store.upsertAuthCredential("anthropic", other);
		expect((await toggleAuthAccount(store, "disable", "anthropic", "dev")).changed).toBe(true);

		await store.deleteProvider("anthropic");
		expect(store.listAuthCredentials("anthropic")).toEqual([]);
		expect((await store.listDisabledCredentials("anthropic")).map(row => row.cause)).not.toContain("manual");
		expect((await toggleAuthAccount(store, "enable", "anthropic", "dev")).changed).toBe(false);
		expect(store.listAuthCredentials("anthropic")).toEqual([]);
	} finally {
		store.close();
	}
});

it("keeps a parked identity-less login when an import adds another identity-less login", async () => {
	using dir = TempDir.createSync("omp-auth-import-anon-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	const anonymous = (tag: string): OAuthCredential => ({
		type: "oauth",
		access: `anon-access-${tag}`,
		refresh: `anon-refresh-${tag}`,
		expires: 1_900_000_000_000,
	});
	try {
		const [parked] = await store.upsertAuthCredential("anon-provider", anonymous("a"));
		expect(store.disableAuthCredentialManually(parked!.id)).toBe("disabled");

		const doc = parseAuthExport(
			JSON.stringify({ version: 1, credentials: [{ provider: "anon-provider", credential: anonymous("b") }] }),
		);
		await importAuthCredentials(store, doc);

		expect(store.enableAuthCredential(parked!.id)).toBe(true);
		expect(store.listAuthCredentials("anon-provider").map(row => row.credential)).toEqual(
			expect.arrayContaining([anonymous("a"), anonymous("b")]),
		);
	} finally {
		store.close();
	}
});

it("matches a #<row id> selector exactly, so #1 never enables row #10", async () => {
	const enabled: number[] = [];
	const store = {
		listAuthCredentials: () => [],
		listDisabledCredentials: async () => [
			{
				id: 10,
				provider: "anthropic",
				type: "oauth" as const,
				cause: MANUAL_DISABLED_CAUSE,
				email: "ten@example.com",
			},
		],
		disableAuthCredentialManually: () => "missing" as const,
		enableAuthCredential: (id: number) => {
			enabled.push(id);
			return true;
		},
	} as unknown as Parameters<typeof toggleAuthAccount>[0];

	const retried = await toggleAuthAccount(store, "enable", "anthropic", "#1");
	expect(retried.changed).toBe(false);
	expect(retried.message).toContain('No anthropic account to enable matches "#1"');
	expect(enabled).toEqual([]);

	expect((await toggleAuthAccount(store, "enable", "anthropic", "#10")).changed).toBe(true);
	expect(enabled).toEqual([10]);
});

it("toggles a login stored under its alias target when given the login alias", async () => {
	using dir = TempDir.createSync("omp-auth-toggle-alias-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	try {
		await store.upsertAuthCredential("openai-codex", login);
		expect((await toggleAuthAccount(store, "disable", "openai-codex-device", "dev")).changed).toBe(true);
		expect(store.listAuthCredentials("openai-codex")).toEqual([]);
		expect((await toggleAuthAccount(store, "enable", "openai-codex-device", "dev")).changed).toBe(true);
		expect(store.listAuthCredentials("openai-codex").map(row => row.credential)).toEqual([login]);
	} finally {
		store.close();
	}
});

it("finds device-bound and broker-local providers in this machine's store", async () => {
	using dir = TempDir.createSync("omp-auth-toggle-local-");
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath(dir.path()));
	try {
		expect(await providerStoredOnThisMachine("google-ai-ultra", dir.path())).toBe(true);
		expect(await providerStoredOnThisMachine("anthropic", dir.path())).toBe(false);
		store.markBrokerLocalProvider("anthropic");
		expect(await providerStoredOnThisMachine("anthropic", dir.path())).toBe(true);
	} finally {
		store.close();
	}
});

it("keeps a parked login out of rotation while its sign-out revocation is pending", async () => {
	using dir = TempDir.createSync("omp-auth-parked-fence-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	const peer = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	try {
		const [row] = await store.upsertAuthCredential("anthropic", login);
		const id = row!.id;
		expect(store.disableAuthCredentialManually(id)).toBe("disabled");
		const revocation = Promise.withResolvers<string | undefined>();
		let revoked: OAuthCredential | undefined;
		const signOut = store.signOutParkedLogin("anthropic", id, credential => {
			revoked = credential;
			return revocation.promise;
		});
		// A peer cannot return the login to rotation while the provider call runs.
		expect(peer.enableAuthCredential(id)).toBe(false);
		revocation.resolve(undefined);
		expect(await signOut).toEqual({ removed: true });
		expect(revoked?.refresh).toBe(login.refresh);
		expect(peer.listAuthCredentials().filter(entry => entry.id === id)).toEqual([]);
		expect(peer.enableAuthCredential(id)).toBe(false);
	} finally {
		peer.close();
		store.close();
	}
});

it("logs out a login that a peer parked after this pool's last snapshot", async () => {
	using dir = TempDir.createSync("omp-auth-parked-stale-");
	const peer = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	const livePool = new AuthStorage(await SqliteAuthCredentialStore.open(dir.join("agent.db")));
	try {
		const [row] = await peer.upsertAuthCredential("anthropic", login);
		const id = row!.id;
		await livePool.credentials.reload();
		expect(livePool.credentials.list("anthropic").map(entry => entry.id)).toEqual([id]);
		// The peer parks the row; this pool still holds it as active.
		expect(peer.disableAuthCredentialManually(id)).toBe("disabled");
		expect(await livePool.credentials.disable(id, "deleted by user")).toBe(true);
		expect(livePool.credentials.list("anthropic")).toEqual([]);
		expect(peer.enableAuthCredential(id)).toBe(false);
	} finally {
		livePool.close();
		peer.close();
	}
});
