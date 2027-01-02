import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredential, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { removeWithRetries } from "../../utils/src/temp";

const PROVIDER = "unit-oauth-rotating";
const TOKEN_URL = "https://auth.example.test/token";
const WHOAMI_URL = "https://api.example.test/whoami";
const TIMED_OUT = { message: `OAuth token refresh timed out for provider: ${PROVIDER}` };
const SHUTDOWN = { message: "OAuth refresh stopped during shutdown" };
const HOUR_MS = 3_600_000;

const oauth = (refresh: string, expires = Date.now() - 60_000): AuthCredential => ({
	type: "oauth",
	access: `access-${refresh}`,
	refresh,
	expires,
});
const rotated = (refresh: string) => ({ access: `access-${refresh}`, refresh, expires: Date.now() + HOUR_MS });

describe("OAuth refresh budget", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore;
	let auth: AuthStorage;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-oauth-refresh-budget-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		auth = new AuthStorage(store, {});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		store.close();
		await removeWithRetries(tempDir);
	});

	async function seed(...credentials: AuthCredential[]): Promise<number[]> {
		await auth.credentials.set(PROVIDER, credentials);
		return store.listAuthCredentials(PROVIDER).map(row => row.id);
	}

	const peerCanLease = (id: number) => store.tryAcquireCredentialRefreshLease(id, "peer", Date.now() + 15_000);

	async function reopenedCredential(): Promise<unknown> {
		const reopened = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		try {
			return reopened.listAuthCredentials(PROVIDER)[0]?.credential;
		} finally {
			reopened.close();
		}
	}

	/** Forced refresh of `credentialId` with a 20ms budget; reports whether the exchange started. */
	function budgetedRefresh(credentialId: number, refreshTimeoutMs = 20) {
		const state = { exchanged: false };
		const promise = auth.oauth.refreshStored(PROVIDER, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs,
			refresh: async () => {
				state.exchanged = true;
				return rotated("r1");
			},
		});
		return { promise, state };
	}

	test("persists a refresh token the provider rotated when post-exchange work outlasts the budget", async () => {
		// Token endpoint that rotates the refresh token on every grant, so the
		// previous one is dead server-side as soon as the grant answers.
		const validRefreshTokens = new Set(["r0"]);
		let rotations = 0;
		// Post-exchange work (e.g. an org lookup) stays pending until the caller has given up.
		const whoamiGate = Promise.withResolvers<void>();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
					const url = String(input);
					if (url === TOKEN_URL) {
						const presented = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
						if (!validRefreshTokens.delete(presented))
							return Response.json({ error: "invalid_grant" }, { status: 400 });
						const next = `r${++rotations}`;
						validRefreshTokens.add(next);
						return Response.json({ access_token: `access-${next}`, refresh_token: next, expires_in: 3600 });
					}
					// Like a real request, the lookup ends early if the exchange is aborted.
					const aborted = Promise.withResolvers<never>();
					init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason), { once: true });
					await Promise.race([whoamiGate.promise, aborted.promise]);
					return Response.json({ orgId: "org-1" });
				},
				{ preconnect: fetch.preconnect },
			),
		);

		const [credentialId] = await seed(oauth("r0"));
		const leaseReleased = Promise.withResolvers<void>();
		const release = store.releaseCredentialRefreshLease.bind(store);
		vi.spyOn(store, "releaseCredentialRefreshLease").mockImplementation((id, owner) => {
			release(id, owner);
			leaseReleased.resolve();
		});

		let exchangeSignal: AbortSignal | undefined;
		const failures: unknown[] = [];
		const refresh = auth.oauth.refreshStored(PROVIDER, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs: 50,
			onRefreshFailure: error => failures.push(error),
			refresh: async (credential, signal) => {
				exchangeSignal = signal;
				const grant = await fetch(TOKEN_URL, {
					method: "POST",
					body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refresh }),
					signal,
				});
				if (!grant.ok) throw new Error(`token endpoint ${grant.status}`);
				const tokens = (await grant.json()) as { access_token: string; refresh_token: string; expires_in: number };
				const whoami = (await (await fetch(WHOAMI_URL, { signal })).json()) as { orgId: string };
				return {
					access: tokens.access_token,
					refresh: tokens.refresh_token,
					expires: Date.now() + tokens.expires_in * 1000,
					orgId: whoami.orgId,
				};
			},
		});

		// The caller stops waiting at the budget and sees the timeout.
		await expect(refresh).rejects.toMatchObject(TIMED_OUT);
		expect(failures).toHaveLength(1);
		expect(validRefreshTokens).toEqual(new Set(["r1"]));

		// The exchange itself runs on and still holds the lease.
		expect(exchangeSignal?.aborted).toBe(false);
		expect(peerCanLease(credentialId!)).toBe(false);
		expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({ refresh: "r0" });

		// Once the post-exchange work answers, the rotated token is persisted and the lease released.
		whoamiGate.resolve();
		await leaseReleased.promise;
		expect(exchangeSignal?.aborted).toBe(false);
		expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-r1",
			refresh: "r1",
			orgId: "org-1",
		});
		expect(peerCanLease(credentialId!)).toBe(true);
	});

	test("a peer waiting on a held lease gives up at its budget", async () => {
		const [credentialId] = await seed(oauth("r0"));
		const hung = Promise.withResolvers<never>();
		const first = auth.oauth.refreshStored(PROVIDER, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs: 50,
			refresh: () => hung.promise,
		});
		await expect(first).rejects.toMatchObject(TIMED_OUT);

		const started = Date.now();
		const peer = budgetedRefresh(credentialId!, 50);
		await expect(peer.promise).rejects.toMatchObject(TIMED_OUT);
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(peer.state.exchanged).toBe(false);
		hung.reject(new Error("done"));
	});

	test("closing auth storage mid-exchange still saves the rotated token and refuses new refreshes", async () => {
		await seed(oauth("r0", 0));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refresh = auth.oauth.refreshStored(PROVIDER, {
			credentialFromRow: row => row,
			refreshTimeoutMs: 1_000,
			refresh: async () => {
				started.resolve();
				await release.promise;
				return rotated("r1");
			},
		});
		await started.promise;
		auth.close();
		await expect(
			auth.oauth.refreshStored(PROVIDER, {
				credentialFromRow: row => row,
				forceRefresh: true,
				refresh: async () => {
					throw new Error("a closed auth storage must not start an exchange");
				},
			}),
		).rejects.toMatchObject(SHUTDOWN);
		release.resolve();
		await expect(refresh).resolves.toMatchObject({ refreshed: true, credential: { refresh: "r1" } });
		expect(await reopenedCredential()).toMatchObject({ type: "oauth", refresh: "r1" });
	});

	test("a late rejection on a non-leased locally minting override adopts the stored successor", async () => {
		const leaseless = new Proxy(store, {
			get(target, key) {
				if (typeof key === "string" && key.endsWith("RefreshLease")) return undefined;
				if (key === "getCredentialRefreshLeaseExpiresAt") return undefined;
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		let exchanges = 0;
		const local = new AuthStorage(leaseless, {
			refreshOAuthCredential: async () => {
				exchanges += 1;
				return rotated(`r${exchanges + 1}`);
			},
			refreshOAuthCredentialMints: true,
		});
		try {
			await local.credentials.set(PROVIDER, [oauth("r0")]);
			const [credentialId] = store.listAuthCredentials(PROVIDER);
			const refreshExpires = Date.now() + HOUR_MS + 60_000;
			const successor: Extract<AuthCredential, { type: "oauth" }> = {
				type: "oauth",
				access: "access-r1",
				refresh: "r1",
				expires: Date.now() + HOUR_MS,
				refreshExpires,
				apiEndpoint: "https://successor.example.test",
			};
			store.updateAuthCredential(credentialId!.id, successor);
			const recovered = await local.oauth.refresh(credentialId!.id, undefined, {
				reason: "auth-recovery",
				rejectedAccess: "access-r0",
			});
			expect(recovered.credential).toMatchObject({
				type: "oauth",
				access: "access-r1",
				refreshExpires,
				apiEndpoint: "https://successor.example.test",
			});
			expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({
				refreshExpires,
				apiEndpoint: "https://successor.example.test",
			});
			expect(exchanges).toBe(0);

			const next = await local.oauth.refresh(credentialId!.id, undefined, {
				reason: "auth-recovery",
				reuseRecentMint: true,
			});
			expect(next.credential).toMatchObject({ type: "oauth", access: "access-r2" });
			expect(exchanges).toBe(1);

			store.updateAuthCredential(credentialId!.id, oauth("r3", Date.now() + HOUR_MS));
			const stored = await local.oauth.refresh(credentialId!.id, undefined, {
				reason: "auth-recovery",
				reuseRecentMint: true,
				rejectedAccess: "access-r0",
			});
			expect(stored.credential).toMatchObject({ type: "oauth", access: "access-r3" });
			expect(exchanges).toBe(1);
		} finally {
			local.close();
		}
	});

	test("a late rejection exchanges the reloaded expiring successor's refresh token", async () => {
		const leaseless = new Proxy(store, {
			get(target, key) {
				if (typeof key === "string" && key.endsWith("RefreshLease")) return undefined;
				if (key === "getCredentialRefreshLeaseExpiresAt") return undefined;
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const seenRefreshTokens: string[] = [];
		const local = new AuthStorage(leaseless, {
			refreshOAuthCredential: async (_provider, _id, credential) => {
				seenRefreshTokens.push(credential.refresh);
				if (credential.refresh !== "r1") throw new Error("invalid_grant");
				return rotated("r2");
			},
			refreshOAuthCredentialMints: true,
		});
		try {
			await local.credentials.set(PROVIDER, [oauth("r0")]);
			const [credentialId] = store.listAuthCredentials(PROVIDER);
			store.updateAuthCredential(credentialId!.id, oauth("r1", Date.now() + 30_000));
			const refreshed = await local.oauth.refresh(credentialId!.id, undefined, {
				reason: "auth-recovery",
				rejectedAccess: "access-r0",
			});
			expect(refreshed.credential).toMatchObject({ type: "oauth", access: "access-r2" });
			expect(seenRefreshTokens).toEqual(["r1"]);
		} finally {
			local.close();
		}
	});

	test("closing auth storage mid-refresh on a store without leases still saves the rotated token", async () => {
		// A store without the durable lease concern refreshes outside `refreshStored`.
		const leaseless = new Proxy(store, {
			get(target, key) {
				if (typeof key === "string" && key.endsWith("RefreshLease")) return undefined;
				if (key === "getCredentialRefreshLeaseExpiresAt") return undefined;
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		auth = new AuthStorage(leaseless, {
			refreshOAuthCredential: async () => {
				started.resolve();
				await release.promise;
				return rotated("r1");
			},
		});
		const [credentialId] = await seed(oauth("r0", 0));
		const refresh = auth.oauth.refresh(credentialId!);
		await started.promise;
		auth.close();
		await expect(auth.oauth.refresh(credentialId!)).rejects.toMatchObject(SHUTDOWN);
		release.resolve();
		await refresh;
		expect(await reopenedCredential()).toMatchObject({ type: "oauth", refresh: "r1" });
	});

	test.each([
		{ outcome: "succeeding", fails: false, result: { refreshed: true }, pooled: [0, 2] },
		{ outcome: "failing", fails: true, result: { removed: true }, pooled: [2] },
	])(
		"a credential removed while a $outcome exchange ran is not restored to the pool",
		async ({ fails, result, pooled }) => {
			const ids = await seed(oauth("a0"), oauth("b0", Date.now() + HOUR_MS), oauth("c0", Date.now() + HOUR_MS));
			const gate = Promise.withResolvers<void>();
			const refresh = auth.oauth.refreshStored(PROVIDER, {
				credentialId: ids[0],
				credentialFromRow: row => row,
				forceRefresh: true,
				isDefinitiveFailure: () => true,
				refresh: async () => {
					await gate.promise;
					if (fails) throw new Error("invalid_grant");
					return rotated("a1");
				},
			});
			await Bun.sleep(0);
			await store.deleteAuthCredential(ids[1]!, "deleted by user");
			gate.resolve();
			await expect(refresh).resolves.toMatchObject(result);
			expect(auth.credentials.list(PROVIDER).map(entry => entry.id)).toEqual(pooled.map(index => ids[index]!));
		},
	);

	test("a waiter whose budget ran out does not take a lease that frees up", async () => {
		const [credentialId] = await seed(oauth("r0"));
		expect(peerCanLease(credentialId!)).toBe(true);
		// The peer lets go exactly when the waiter's budget has run out.
		const start = Date.now();
		const sleep = Bun.sleep;
		vi.spyOn(Bun, "sleep").mockImplementation(async ms => {
			await sleep(ms);
			if (Date.now() - start >= 20) store.releaseCredentialRefreshLease(credentialId!, "peer");
		});
		const waiter = budgetedRefresh(credentialId!);
		await expect(waiter.promise).rejects.toMatchObject(TIMED_OUT);
		expect(waiter.state.exchanged).toBe(false);
	});

	test("a caller whose lease acquisition outlasts its budget does not start the exchange", async () => {
		const [credentialId] = await seed(oauth("r0"));
		// Acquisition succeeds, but only after a SQLite busy wait longer than the budget.
		const acquire = store.tryAcquireCredentialRefreshLease.bind(store);
		vi.spyOn(store, "tryAcquireCredentialRefreshLease").mockImplementation((id, owner, expiresAt) => {
			const acquired = acquire(id, owner, expiresAt);
			Bun.sleepSync(30);
			return acquired;
		});
		const caller = budgetedRefresh(credentialId!);
		await expect(caller.promise).rejects.toMatchObject(TIMED_OUT);
		expect(caller.state.exchanged).toBe(false);
		expect(acquire(credentialId!, "peer", Date.now() + 15_000)).toBe(true);
	});
});
