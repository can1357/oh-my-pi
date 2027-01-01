import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test, vi } from "bun:test";
import { withOAuthAccess } from "@oh-my-pi/pi-ai/auth-retry";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const PROVIDER = "unit-oauth-select";

function fixtureAccount(suffix: string) {
	return oauthCredential(suffix, { accountId: `acc-${suffix}`, email: `${suffix}@example.com` });
}

function stubExchange(onExchange?: (credential: OAuthCredentials) => void): void {
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
		const credential = credentials[provider];
		if (!credential) return null;
		onExchange?.(credential);
		return { newCredentials: credential, apiKey: credential.access };
	});
}

async function seed(storage: AuthStorage, suffixes = ["a", "b", "c"]): Promise<void> {
	await storage.credentials.set(PROVIDER, suffixes.map(fixtureAccount));
}

describe("AuthStorage OAuth account selection", () => {
	const fixture = diskAuthFixture();
	afterEach(() => vi.restoreAllMocks());

	test("oauth.accounts reports stored order, positions, and identity without refreshing", async () => {
		const storage = fixture.auth;

		const refreshSpy = vi.spyOn(oauthUtils, "getOAuthApiKey");
		await seed(storage);

		const accounts = storage.oauth.accounts(PROVIDER);

		expect(accounts.map(a => a.position)).toEqual([0, 1, 2]);
		expect(accounts.map(a => a.accountId)).toEqual(["acc-a", "acc-b", "acc-c"]);
		expect(accounts.map(a => a.email)).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
		// Read-only: listing must not refresh any token.
		expect(refreshSpy).not.toHaveBeenCalled();
	});

	test("sessions.pin selects and restores the exact stored account", async () => {
		const storage = fixture.auth;
		const credentialStore = fixture.store;

		stubExchange();
		await seed(storage);
		const accounts = storage.oauth.accounts(PROVIDER, "session-pin");
		const target = accounts[1];
		if (!target) throw new Error("expected second OAuth account");

		expect(accounts.some(account => account.active)).toBe(false);
		expect(storage.sessions.pin(PROVIDER, "session-pin", -1)).toBe(false);
		expect(storage.sessions.pin(PROVIDER, "session-pin", target.credentialId)).toBe(true);
		expect(storage.oauth.identity(PROVIDER, "session-pin")?.email).toBe("b@example.com");
		expect(
			storage.oauth
				.accounts(PROVIDER, "session-pin")
				.filter(account => account.active)
				.map(account => account.email),
		).toEqual(["b@example.com"]);
		expect(
			await withOAuthAccess(storage, PROVIDER, access => Promise.resolve(access.email), {
				sessionId: "session-pin",
			}),
		).toBe("b@example.com");

		const restored = new AuthStorage(credentialStore);
		await restored.credentials.reload();
		expect(restored.oauth.identity(PROVIDER, "session-pin")?.email).toBe("b@example.com");
		expect(restored.oauth.accounts(PROVIDER, "session-pin").find(account => account.active)?.credentialId).toBe(
			target.credentialId,
		);
	});

	test("reuses a pinned login with a null refresh token until expiry, then falls back on a dead grant", async () => {
		const storage = fixture.auth;
		await seed(storage, ["a", "b"]);
		const [fallback, pinned] = storage.oauth.accounts(PROVIDER);
		// A stored row can contain JSON null even though the typed login API requires a string.
		using db = new Database(fixture.dbPath);
		db.run("UPDATE auth_credentials SET data = json_set(data, '$.refresh', NULL) WHERE id = ?", [
			pinned.credentialId,
		]);
		await storage.credentials.reload();
		expect(storage.sessions.pin(PROVIDER, "session", pinned.credentialId)).toBe(true);

		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		expect(await storage.keys.getWithCredential(PROVIDER, "session")).toMatchObject({
			apiKey: "access-b",
			credentialId: pinned.credentialId,
		});
		expect(refresh).not.toHaveBeenCalled();

		db.run("UPDATE auth_credentials SET data = json_set(data, '$.expires', 1) WHERE id = ?", [pinned.credentialId]);
		await storage.credentials.reload();
		expect(await storage.keys.getWithCredential(PROVIDER, "session")).toMatchObject({
			apiKey: "access-a",
			credentialId: fallback.credentialId,
		});
		expect(storage.oauth.accounts(PROVIDER).map(account => account.credentialId)).toEqual([fallback.credentialId]);
	});

	test("inherited session affinity keeps usage rotation on the selected account", async () => {
		const storage = fixture.auth;

		stubExchange();
		await seed(storage, ["a", "b"]);
		const accountB = storage.oauth.accounts(PROVIDER)[1];
		if (!accountB) throw new Error("expected second OAuth account");
		expect(storage.sessions.pin(PROVIDER, "parent-session", accountB.credentialId)).toBe(true);

		expect(storage.sessions.inherit("parent-session", "child-session")).toBe(1);
		expect(storage.oauth.accounts(PROVIDER, "child-session").find(account => account.active)?.email).toBe(
			"b@example.com",
		);
		expect(
			await withOAuthAccess(storage, PROVIDER, access => Promise.resolve(access.email), {
				sessionId: "child-session",
			}),
		).toBe("b@example.com");

		const outcome = await storage.limits.markReached(PROVIDER, "child-session", { retryAfterMs: 60_000 });
		expect(outcome.switched).toBe(true);
		expect(
			await withOAuthAccess(storage, PROVIDER, access => Promise.resolve(access.email), {
				sessionId: "child-session",
			}),
		).toBe("a@example.com");
	});

	test("tries undiscovered accounts before reusing rate-limited discovery matches", async () => {
		const storage = fixture.auth;

		stubExchange();
		const accounts = ["a", "b", "c", "d", "e", "f", "g"];
		await seed(storage, accounts);
		const options = { accountIds: ["acc-a", "acc-b"] };
		const sessionId = "partial-discovery-failover";
		const attempted: string[] = [];
		const error = new ProviderHttpError(
			"This request would exceed your account's rate limit. Please try again later. retry-after-ms=13724000",
			429,
		);

		for (const _account of accounts) {
			const key = await storage.keys.get(PROVIDER, sessionId, options);
			if (!key) throw new Error("expected a stored account");
			attempted.push(key);
			const rotation = await storage.limits.rotate(PROVIDER, sessionId, { error, apiKey: key });
			expect(rotation.switched).toBe(attempted.length < accounts.length);
		}

		expect(new Set(attempted)).toEqual(new Set(accounts.map(account => `access-${account}`)));
		expect(new Set(attempted.slice(0, 2))).toEqual(new Set(["access-a", "access-b"]));
		// With every account blocked, the normal last-resort lookup still prefers discovery matches.
		expect(await storage.keys.get(PROVIDER, sessionId, options)).toMatch(/^access-[ab]$/);
	});

	test("resolves the account at the requested position by ID and touches only that one", async () => {
		const storage = fixture.auth;

		const seen: string[] = [];
		stubExchange(credential => {
			seen.push(credential.access);
		});
		await seed(storage);

		for (const [position, suffix] of [
			[0, "a"],
			[1, "b"],
			[2, "c"],
		] as const) {
			seen.length = 0;
			const account = storage.oauth.accounts(PROVIDER)[position];
			if (!account) throw new Error("expected OAuth account at position");
			const result = await storage.oauth.accessById(PROVIDER, account.credentialId);
			expect(result?.ok).toBe(true);
			if (!result?.ok) throw new Error("expected ok resolution");
			expect(result.accountId).toBe(`acc-${suffix}`);
			expect(result.accessToken).toBe(`access-${suffix}`);
			// Only the targeted credential is resolved — no sibling is touched.
			expect(seen).toEqual([`access-${suffix}`]);
		}
	});

	test.each([false, true])(
		"force-refreshes the durable row even if a lower row disappears (%p)",
		async removeLower => {
			const store = fixture.store;
			const refreshed: number[] = [];
			const storage = new AuthStorage(store, {
				refreshOAuthCredential: async (_provider, credentialId, credential) => {
					refreshed.push(credentialId);
					return { ...credential, access: `${credential.access}-reminted`, expires: Date.now() + 3_600_000 };
				},
			});
			stubExchange();
			await seed(storage);
			const [lower, target] = storage.oauth.accounts(PROVIDER);
			if (removeLower) {
				// Force the refresh to re-list durable rows after a peer's lease.
				expect(store.tryAcquireCredentialRefreshLease(target.credentialId, "peer", Date.now() + 60_000)).toBe(true);
			}
			const pending = storage.oauth.accessById(PROVIDER, target.credentialId, { forceRefresh: true });
			if (removeLower) {
				await store.deleteAuthCredential(lower.credentialId, "oauth refresh failed: invalid_grant");
				store.releaseCredentialRefreshLease(target.credentialId, "peer");
			}
			expect(await pending).toMatchObject({
				ok: true,
				credentialId: target.credentialId,
				accountId: "acc-b",
				accessToken: "access-b-reminted",
			});
			const accesses = store
				.listAuthCredentials(PROVIDER)
				.map(({ credential }) => (credential.type === "oauth" ? credential.access : null));
			expect(accesses).toEqual(
				removeLower ? ["access-b-reminted", "access-c"] : ["access-a", "access-b-reminted", "access-c"],
			);
			expect(await storage.oauth.accessById(PROVIDER, target.credentialId)).toMatchObject({
				ok: true,
				accessToken: "access-b-reminted",
			});
			expect(refreshed).toEqual([target.credentialId]);
		},
	);

	test("oauth.accessById auth-recovery force reuses this process's recent mint", async () => {
		const storage = fixture.auth;

		let mints = 0;
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			mints += 1;
			return { ...credential, access: `access-b-mint-${mints}`, expires: Date.now() + 60 * 60_000 };
		});
		stubExchange();
		await seed(storage, ["a", "b"]);
		const target = storage.oauth.accounts(PROVIDER)[1];
		if (!target) throw new Error("expected second OAuth account");
		const recovery = { forceRefresh: true, refreshReason: "auth-recovery" as const };

		expect(await storage.oauth.accessById(PROVIDER, target.credentialId, recovery)).toMatchObject({
			accessToken: "access-b-mint-1",
		});
		expect(await storage.oauth.accessById(PROVIDER, target.credentialId, recovery)).toMatchObject({
			accessToken: "access-b-mint-1",
		});
		expect(mints).toBe(1);
		// A generic forced refresh still mints.
		expect(await storage.oauth.accessById(PROVIDER, target.credentialId, { forceRefresh: true })).toMatchObject({
			accessToken: "access-b-mint-2",
		});
	});

	test("oauth.accessById passes over an API-key override only when asked to", async () => {
		const storage = fixture.auth;
		stubExchange();
		await seed(storage, ["a", "b"]);
		const target = storage.oauth.accounts(PROVIDER)[1];
		if (!target) throw new Error("expected second OAuth account");
		for (const override of ["setRuntime", "setConfig"] as const) {
			storage.keys[override](PROVIDER, "override");
			expect(await storage.oauth.accessById(PROVIDER, target.credentialId)).toBeUndefined();
			expect(await storage.oauth.accessById(PROVIDER, target.credentialId, { ignoreOverrides: true })).toMatchObject(
				{ ok: true, accessToken: "access-b" },
			);
			storage.keys.removeRuntime(PROVIDER);
		}
	});

	test("resolving the selected account by ID fails without touching siblings", async () => {
		const storage = fixture.auth;

		// The targeted account (acc-b) fails definitively; siblings would refresh fine.
		const seen: string[] = [];
		stubExchange(credential => {
			seen.push(credential.access);
			if (credential.access === "access-b") throw new Error("invalid_grant");
		});
		await seed(storage);

		const account = storage.oauth.accounts(PROVIDER)[1];
		if (!account) throw new Error("expected second OAuth account");
		const result = await storage.oauth.accessById(PROVIDER, account.credentialId);

		expect(result?.ok).toBe(false);
		if (!result || result.ok) throw new Error("expected failed resolution");
		// Reports the requested account, never a sibling's token.
		expect(result.accountId).toBe("acc-b");
		expect("accessToken" in result).toBe(false);
		// Target-only: no sibling credential was refreshed/rotated on the failure path.
		expect(seen).toEqual(["access-b"]);
	});
});
