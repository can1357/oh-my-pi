import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AuthBrokerClient, RemoteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage, type OAuthCredential, REMOTE_REFRESH_SENTINEL } from "@oh-my-pi/pi-ai/auth-storage";
import { redactCredentialForWire } from "../src/auth/pool";
import { encodeTestJwt as jwt } from "./helpers/jwt";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const SUB = "user-123";
const EMAIL = "person@example.com";

function kiloCredential(suffix: string, overrides: Partial<OAuthCredential> = {}): OAuthCredential {
	return oauthCredential(suffix, {
		refresh: `rt-${suffix}`,
		accountId: SUB,
		email: EMAIL,
		scope: "kilo-gateway:inference kilo-gateway:profile.read",
		...overrides,
	});
}

function sha256Hex(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

describe("kilo UTS credential identity", () => {
	const fixture = diskAuthFixture();
	const save = (suffix: string, overrides?: Partial<OAuthCredential>) =>
		fixture.store.upsertAuthCredential("kilo", kiloCredential(suffix, overrides));

	function expectIdentities(...keys: string[]): void {
		using db = new Database(fixture.dbPath, { readonly: true });
		const rows = db
			.query("SELECT identity_key, disabled_cause FROM auth_credentials WHERE provider = 'kilo' ORDER BY id")
			.all();
		expect(rows).toEqual(keys.map(identity_key => ({ identity_key, disabled_cause: null })));
	}

	it("keeps Personal and multiple Org logins for one account side by side", async () => {
		await save("personal");
		await save("org-a", { orgId: "org-a", orgName: "Org A" });
		await save("org-b", { orgId: "org-b", orgName: "Org B" });
		expectIdentities(`oauth:account:${SUB}`, `oauth:account:${SUB}|org:org-a`, `oauth:account:${SUB}|org:org-b`);
	});

	it("updates the same account+org row in place even when the email changes", async () => {
		await save("org-a", { orgId: "org-a" });
		await save("org-a-renewed", { orgId: "org-a", email: "other@example.com" });
		expectIdentities(`oauth:account:${SUB}|org:org-a`);
		const [row] = fixture.store.listAuthCredentials("kilo");
		expect(row?.credential).toMatchObject({ access: "access-org-a-renewed", email: "other@example.com" });
	});

	it("gives broker-redacted sentinel rows the same account identity as real UTS rows", async () => {
		await save("org-real", { orgId: "org-a" });
		// The broker snapshot row for the same account+org carries only the
		// sentinel refresh; it must land on the same identity key (in place),
		// not a second legacy row.
		await save("org-broker", { orgId: "org-a", refresh: REMOTE_REFRESH_SENTINEL });
		expectIdentities(`oauth:account:${SUB}|org:org-a`);
		const [row] = fixture.store.listAuthCredentials("kilo");
		expect(row?.credential).toMatchObject({ refresh: REMOTE_REFRESH_SENTINEL });

		await save("personal-broker", { refresh: REMOTE_REFRESH_SENTINEL });
		expectIdentities(`oauth:account:${SUB}|org:org-a`, `oauth:account:${SUB}`);
	});

	it("keeps a legacy refresh-less row separate from UTS rows", async () => {
		await save("legacy", { refresh: "", orgId: undefined });
		await save("personal");
		await save("org-a", { orgId: "org-a" });
		expectIdentities(`email:${EMAIL}`, `oauth:account:${SUB}`, `oauth:account:${SUB}|org:org-a`);
	});

	it("keeps pre-migration account-keyed and email-less legacy rows separate from Personal UTS logins", async () => {
		// Pre-migration legacy row with persisted `account:<sub>` identity key.
		await save("legacy-pre-migration", { refresh: "", email: undefined, orgId: undefined });
		{
			using db = new Database(fixture.dbPath);
			db.query("UPDATE auth_credentials SET identity_key = ? WHERE provider = 'kilo'").run(`account:${SUB}`);
		}
		await save("personal");
		expectIdentities(`account:${SUB}`, `oauth:account:${SUB}`);
		const rows = fixture.store.listAuthCredentials("kilo");
		expect(rows.map(row => row.credential)).toEqual([
			expect.objectContaining({ access: "access-legacy-pre-migration", refresh: "" }),
			expect.objectContaining({ access: "access-personal", refresh: "rt-personal" }),
		]);

		// Re-saving an email-less legacy row updates the legacy row only and leaves the UTS row intact.
		await save("legacy-renewed", { refresh: "", email: undefined, orgId: undefined });
		expectIdentities(`account:${SUB}`, `oauth:account:${SUB}`);
		const afterLegacyRenew = fixture.store.listAuthCredentials("kilo");
		expect(afterLegacyRenew.map(row => row.credential)).toEqual([
			expect.objectContaining({ access: "access-legacy-renewed", refresh: "" }),
			expect.objectContaining({ access: "access-personal", refresh: "rt-personal" }),
		]);
	});

	it("preserves both redacted legacy and Personal UTS rows on broker reload using host identityKey", async () => {
		const legacyRedacted = redactCredentialForWire(kiloCredential("legacy", { refresh: "", orgId: undefined }));
		const personalRedacted = redactCredentialForWire(kiloCredential("personal", { orgId: undefined }));
		const disableCredential = vi.fn(async () => ({ ok: true }));
		const now = Date.now();
		const remote = new RemoteAuthCredentialStore({
			client: { disableCredential } as unknown as AuthBrokerClient,
			initialSnapshot: {
				generation: 1,
				generatedAt: now,
				serverNowMs: now,
				refresher: { enabled: false, intervalMs: 60_000, skewMs: 60_000, nextSweepInMs: 60_000 },
				credentials: [
					{
						id: 10,
						provider: "kilo",
						credential: legacyRedacted,
						identityKey: `account:${SUB}`,
						rotatesInMs: null,
					},
					{
						id: 11,
						provider: "kilo",
						credential: personalRedacted,
						identityKey: `oauth:account:${SUB}`,
						rotatesInMs: null,
					},
				],
			},
			streamSnapshots: false,
		});
		const storage = new AuthStorage(remote);
		try {
			await storage.credentials.reload();
			expect(disableCredential).not.toHaveBeenCalled();
			expect(storage.credentials.list("kilo")).toHaveLength(2);

			// Session account pools must also enforce the authoritative host identityKey:
			// a legacy-restricted session admits only row 10; a UTS-restricted session admits only row 11.
			storage.sessions.restrict("kilo", "sess-legacy", [`account:${SUB}`]);
			const legacyPick = await storage.keys.getWithCredential("kilo", "sess-legacy");
			expect(legacyPick?.credentialId).toBe(10);

			storage.sessions.restrict("kilo", "sess-uts", [`oauth:account:${SUB}`]);
			const utsPick = await storage.keys.getWithCredential("kilo", "sess-uts");
			expect(utsPick?.credentialId).toBe(11);
		} finally {
			storage.close();
			remote.close();
		}
	});
});

describe("kilo UTS refresh checkpoint", () => {
	const fixture = diskAuthFixture();

	it("reserves once, honors the retry window, then blocks replay of a spent token", async () => {
		await fixture.store.upsertAuthCredential("kilo", kiloCredential("personal"));
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");
		const fingerprint = sha256Hex("rt-personal");
		const now = Date.now();

		// The fence requires a live lease: owner-1 holds it for the whole test.
		expect(fixture.store.tryAcquireCredentialRefreshLease?.(row.id, "owner-1", now + 120_000)).toBe(true);

		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now)).toEqual({
			state: "reserved",
		});
		// A caller that does not hold the lease is stale, never reserved/blocked.
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-2", now)).toEqual({
			state: "stale",
		});
		// Unresolved reservation by the lease holder: the token may already be spent, never replay.
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now)).toEqual({
			state: "blocked",
		});

		// A retry recorded by anyone but the reserving owner must not convert
		// the reservation: the guarded UPDATE only touches the owner's row.
		fixture.store.recordRefreshCheckpointRetry?.(row.id, fingerprint, "owner-2", 30_000, now);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now)).toEqual({
			state: "blocked",
		});

		fixture.store.recordRefreshCheckpointRetry?.(row.id, fingerprint, "owner-1", 30_000, now);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now + 1)).toEqual({
			state: "retry",
			retryAfterMs: 29_999,
		});
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now + 30_000)).toEqual({
			state: "reserved",
		});

		// The re-reservation after the window is unresolved again: reserving
		// the same fingerprint once more blocks instead of replaying.
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now + 60_000)).toEqual({
			state: "blocked",
		});
		// A late retry record from a non-owner must not convert the
		// unresolved reservation into a safe window.
		fixture.store.recordRefreshCheckpointRetry?.(row.id, fingerprint, "someone-else", 30_000, now + 60_000);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now + 60_001)).toEqual({
			state: "blocked",
		});
	});

	it("returns stale without touching the checkpoint when the lease is not held, the row rotated, or the row is disabled", async () => {
		await fixture.store.upsertAuthCredential("kilo", kiloCredential("personal"));
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");
		const fingerprint = sha256Hex("rt-personal");
		const now = Date.now();
		const checkpointCount = () => {
			using db = new Database(fixture.dbPath, { readonly: true });
			const count = db.query("SELECT COUNT(*) AS n FROM auth_refresh_checkpoints").get() as { n: number };
			return count.n;
		};

		// No lease held: stale, and nothing is written.
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-x", now)).toEqual({
			state: "stale",
		});
		expect(checkpointCount()).toBe(0);

		// Lease held, but the row rotated away from the reserved token: stale.
		expect(fixture.store.tryAcquireCredentialRefreshLease?.(row.id, "owner-1", now + 60_000)).toBe(true);
		fixture.store.updateAuthCredential(row.id, kiloCredential("successor"));
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now)).toEqual({
			state: "stale",
		});
		expect(checkpointCount()).toBe(0);

		// Disabled row: stale even for the successor fingerprint.
		using db = new Database(fixture.dbPath);
		db.query("UPDATE auth_credentials SET disabled_cause = 'disabled' WHERE id = ?").run(row.id);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, sha256Hex("rt-successor"), "owner-1", now)).toEqual({
			state: "stale",
		});
		expect(checkpointCount()).toBe(0);
	});
});

describe("kilo UTS refresh no-replay through AuthStorage", () => {
	const fixture = diskAuthFixture();
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("posts a 429-reserved token only after the retry window, then rotates and supersedes the checkpoint on next reserve", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("personal", { orgId: "org-9", expires: Date.now() - 1000 }),
		);
		await fixture.auth.credentials.reload();
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");

		let tokenPosts = 0;
		globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
			expect(String(input)).toBe("https://uts.kiloapps.io/token");
			tokenPosts += 1;
			if (tokenPosts === 1) {
				return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
					status: 429,
					headers: { "Retry-After": "30", "content-type": "application/json" },
				});
			}
			return Response.json({
				refresh_token: "rt-rotated",
				refresh_token_expires_in: 86_400,
				issued_tokens: [
					{
						access_token: jwt({ sub: SUB, org: "org-9", exp: 4_102_444_800 }),
						token_type: "Bearer",
						scope: "kilo-gateway:inference",
						audience: "kilo-gateway",
						expires_in: 3600,
					},
				],
			});
		}) as unknown as typeof fetch;

		await fixture.auth.oauth.refresh(row.id).catch(() => undefined);
		expect(tokenPosts).toBe(1);
		const retryDeadline = (() => {
			using db = new Database(fixture.dbPath, { readonly: true });
			const row = db.query("SELECT retry_after_ms FROM auth_refresh_checkpoints").get() as {
				retry_after_ms: number;
			};
			return row.retry_after_ms;
		})();
		// Inside the Retry-After window the checkpoint refuses a second POST and
		// must not re-record (extend) the retry deadline.
		await fixture.auth.oauth.refresh(row.id).catch(() => undefined);
		expect(tokenPosts).toBe(1);
		{
			using db = new Database(fixture.dbPath, { readonly: true });
			const row = db.query("SELECT retry_after_ms FROM auth_refresh_checkpoints").get() as {
				retry_after_ms: number;
			};
			expect(row.retry_after_ms).toBe(retryDeadline);
		}

		// Expire the durable retry deadline, then refresh rotates the token.
		{
			using db = new Database(fixture.dbPath);
			db.query("UPDATE auth_refresh_checkpoints SET retry_after_ms = ? WHERE credential_id = ?").run(
				Date.now() - 1000,
				row.id,
			);
		}
		await fixture.auth.oauth.refresh(row.id);
		expect(tokenPosts).toBe(2);
		const [updated] = fixture.store.listAuthCredentials("kilo");
		expect(updated?.credential).toMatchObject({ refresh: "rt-rotated", orgId: "org-9" });

		// The save does not clear the checkpoint: it still names the spent
		// token (unresolved), so a crash-rolled-back successor cannot replay.
		{
			using db = new Database(fixture.dbPath, { readonly: true });
			const checkpoint = db
				.query("SELECT fingerprint, retry_after_ms FROM auth_refresh_checkpoints WHERE credential_id = ?")
				.get(row.id) as { fingerprint: string; retry_after_ms: number | null };
			expect(checkpoint.fingerprint).toBe(sha256Hex("rt-personal"));
			expect(checkpoint.retry_after_ms).toBeNull();
		}
		// The next reservation observes the persisted successor and supersedes.
		expect(fixture.store.tryAcquireCredentialRefreshLease?.(row.id, "owner-next", Date.now() + 120_000)).toBe(true);
		expect(
			fixture.store.reserveRefreshCheckpoint?.(row.id, sha256Hex("rt-rotated"), "owner-next", Date.now()),
		).toEqual({
			state: "reserved",
		});
	});

	it("adopts the successor without POSTing when a peer rotates between read and reserve", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("personal", { orgId: "org-9", expires: Date.now() - 1000 }),
		);
		await fixture.auth.credentials.reload();
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");

		let tokenPosts = 0;
		globalThis.fetch = (async () => {
			tokenPosts += 1;
			return Response.json({
				refresh_token: "rt-a-rotated",
				issued_tokens: [
					{
						access_token: jwt({ sub: SUB, org: "org-9", exp: 4_102_444_800 }),
						token_type: "Bearer",
						scope: "kilo-gateway:inference",
						audience: "kilo-gateway",
						expires_in: 3600,
					},
				],
			});
		}) as unknown as typeof fetch;

		// Pause worker A at its reservation: a peer's lease has expired, the
		// peer takes over, rotates the row to the successor, clears the
		// checkpoint, and releases — all before A's reservation lands.
		const originalReserve = fixture.store.reserveRefreshCheckpoint.bind(fixture.store);
		let observedState: string | undefined;
		let peerDone = false;
		const reserveSpy = vi.spyOn(fixture.store, "reserveRefreshCheckpoint").mockImplementation((...args) => {
			const [credentialId, _fingerprint, , nowMs] = args;
			if (!peerDone) {
				peerDone = true;
				using db = new Database(fixture.dbPath);
				db.query("UPDATE auth_credential_refresh_leases SET expires_at_ms = ? WHERE credential_id = ?").run(
					nowMs - 1000,
					credentialId,
				);
				fixture.store.tryAcquireCredentialRefreshLease(credentialId, "peer-owner", nowMs + 60_000);
				fixture.store.updateAuthCredential(credentialId, kiloCredential("successor", { orgId: "org-9" }));
				fixture.store.releaseCredentialRefreshLease(credentialId, "peer-owner");
			}
			const result = originalReserve(...args);
			observedState = result.state;
			return result;
		});
		try {
			const result = await fixture.auth.oauth.refresh(row.id);
			expect(observedState).toBe("stale");
			expect(tokenPosts).toBe(0);
			// `oauth.refresh(id)` returns a broker snapshot entry (refresh
			// redacted to the sentinel); the successor access token proves the
			// authoritative row was adopted, and the store holds its real grant.
			expect(result.credential).toMatchObject({ access: "access-successor", orgId: "org-9" });
			const [adopted] = fixture.store.listAuthCredentials("kilo");
			expect(adopted?.credential).toMatchObject({ refresh: "rt-successor", access: "access-successor" });
			using db = new Database(fixture.dbPath, { readonly: true });
			const count = db.query("SELECT COUNT(*) AS n FROM auth_refresh_checkpoints").get() as { n: number };
			expect(count.n).toBe(0);
		} finally {
			reserveSpy.mockRestore();
		}
	});

	it("a throwing checkpoint reservation leaks no renewal timer or rejection", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("personal", { orgId: "org-9", expires: Date.now() - 1000 }),
		);
		await fixture.auth.credentials.reload();
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");

		let tokenPosts = 0;
		globalThis.fetch = (async () => {
			tokenPosts += 1;
			return Response.json({
				refresh_token: "rt-rotated",
				issued_tokens: [
					{
						access_token: jwt({ sub: SUB, org: "org-9", exp: 4_102_444_800 }),
						token_type: "Bearer",
						scope: "kilo-gateway:inference",
						audience: "kilo-gateway",
						expires_in: 3600,
					},
				],
			});
		}) as unknown as typeof fetch;

		let renewCalls = 0;
		const originalRenew = fixture.store.renewCredentialRefreshLease.bind(fixture.store);
		const renewSpy = vi.spyOn(fixture.store, "renewCredentialRefreshLease").mockImplementation((...args) => {
			renewCalls += 1;
			return originalRenew(...args);
		});
		const reserveSpy = vi.spyOn(fixture.store, "reserveRefreshCheckpoint").mockImplementation(() => {
			throw new Error("database is locked");
		});
		const rejections: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			let caught: unknown;
			try {
				await fixture.auth.oauth.refresh(row.id);
			} catch (error) {
				caught = error;
			}
			expect(String(caught)).toContain("database is locked");
			// The exchange never started: the failing reservation is the only checkpoint touch.
			expect(tokenPosts).toBe(0);
			// The lease was left/released by the outer finally, not held by a leaked loop.
			expect(fixture.store.getCredentialRefreshLeaseHolder?.(row.id)).toBeUndefined();
			// The reservation precedes arming the renewal loop and backstop, so
			// the unwind is immediate: no renewal was ever scheduled or fired.
			expect(renewCalls).toBe(0);
			expect(rejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			reserveSpy.mockRestore();
			renewSpy.mockRestore();
		}
	}, 15_000);

	it("retries the checkpoint cooldown write on SQLITE_BUSY and surfaces the saved cooldown as transient", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("personal", { orgId: "org-9", expires: Date.now() - 1000 }),
		);
		await fixture.auth.credentials.reload();
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");

		let tokenPosts = 0;
		globalThis.fetch = (async () => {
			tokenPosts += 1;
			return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
				status: 429,
				headers: { "Retry-After": "30", "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		// The first cooldown write hits a busy store; only the write retries.
		const originalRecord = fixture.store.recordRefreshCheckpointRetry.bind(fixture.store);
		let recordCalls = 0;
		const recordSpy = vi.spyOn(fixture.store, "recordRefreshCheckpointRetry").mockImplementation((...args) => {
			recordCalls += 1;
			if (recordCalls === 1) {
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			}
			return originalRecord(...args);
		});
		try {
			await fixture.auth.oauth.refresh(row.id).catch(() => undefined);
		} finally {
			recordSpy.mockRestore();
		}
		expect(recordCalls).toBeGreaterThanOrEqual(2);
		expect(tokenPosts).toBe(1);
		{
			using db = new Database(fixture.dbPath, { readonly: true });
			const checkpoint = db
				.query("SELECT retry_after_ms FROM auth_refresh_checkpoints WHERE credential_id = ?")
				.get(row.id) as { retry_after_ms: number | null };
			expect(checkpoint.retry_after_ms).toBeGreaterThan(Date.now());
		}

		// The saved cooldown classifies transient through public key resolution
		// instead of reading as a missing credential, and never re-POSTs.
		await expect(fixture.auth.keys.getWithCredential("kilo")).rejects.toThrow("temporarily unavailable");
		expect(tokenPosts).toBe(1);
	});

	it("does not adopt the unchanged bearer when the reservation fence goes stale", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("personal", { orgId: "org-9", expires: Date.now() - 1000 }),
		);
		await fixture.auth.credentials.reload();
		const [row] = fixture.store.listAuthCredentials("kilo");
		if (!row) throw new Error("missing kilo row");

		let tokenPosts = 0;
		globalThis.fetch = (async () => {
			tokenPosts += 1;
			return Response.json({ refresh_token: "rt-rotated", issued_tokens: [] });
		}) as unknown as typeof fetch;

		// Lose the lease between read and reserve without any rotation: the
		// unchanged row must not be adopted as a fresh successor.
		const originalReserve = fixture.store.reserveRefreshCheckpoint.bind(fixture.store);
		const reserveSpy = vi.spyOn(fixture.store, "reserveRefreshCheckpoint").mockImplementation((...args) => {
			const [credentialId, , owner] = args;
			fixture.store.releaseCredentialRefreshLease(credentialId, owner);
			return originalReserve(...args);
		});
		try {
			await expect(fixture.auth.oauth.refresh(row.id)).rejects.toThrow("lost ownership");
			expect(tokenPosts).toBe(0);
		} finally {
			reserveSpy.mockRestore();
		}
	});

	it("rotates the second expired row when the first is checkpoint-blocked", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("org-a", { orgId: "org-a", email: "a@example.com", expires: Date.now() - 1000 }),
		);
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("org-b", { orgId: "org-b", email: "b@example.com", expires: Date.now() - 1000 }),
		);
		await fixture.auth.credentials.reload();
		const rows = fixture.store.listAuthCredentials("kilo");
		const [rowA, rowB] = rows;
		if (!rowA || !rowB) throw new Error("missing kilo rows");

		// Row A carries an unresolved reservation from an interrupted exchange.
		const now = Date.now();
		expect(fixture.store.tryAcquireCredentialRefreshLease(rowA.id, "owner-x", now + 120_000)).toBe(true);
		expect(fixture.store.reserveRefreshCheckpoint(rowA.id, sha256Hex("rt-org-a"), "owner-x", now)).toEqual({
			state: "reserved",
		});
		fixture.store.releaseCredentialRefreshLease(rowA.id, "owner-x");

		const postedRefreshTokens: Array<string | null> = [];
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const params = new URLSearchParams(String(init?.body ?? ""));
			postedRefreshTokens.push(params.get("refresh_token"));
			return Response.json({
				refresh_token: "rt-org-b-rotated",
				refresh_token_expires_in: 86_400,
				issued_tokens: [
					{
						access_token: jwt({ sub: SUB, org: "org-b", exp: 4_102_444_800 }),
						token_type: "Bearer",
						scope: "kilo-gateway:inference",
						audience: "kilo-gateway",
						expires_in: 3600,
					},
				],
			});
		}) as unknown as typeof fetch;

		const resolved = await fixture.auth.keys.getWithCredential("kilo");
		expect(resolved?.credentialId).toBe(rowB.id);
		// Only row B ever POSTed; row A's blocked token was never replayed.
		expect(postedRefreshTokens).toEqual(["rt-org-b"]);
		const updatedB = fixture.store.listAuthCredentials("kilo").find(entry => entry.id === rowB.id);
		expect(updatedB?.credential).toMatchObject({ refresh: "rt-org-b-rotated", orgId: "org-b" });
	});

	it("preserves exactCredentialId when an earlier pool row is removed during forced preflight", async () => {
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("row-x", { orgId: "org-x", email: "x@example.com", expires: Date.now() + 3_600_000 }),
		);
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("row-a", { orgId: "org-a", email: "a@example.com", expires: Date.now() + 3_600_000 }),
		);
		await fixture.store.upsertAuthCredential(
			"kilo",
			kiloCredential("row-b", { orgId: "org-b", email: "b@example.com", expires: Date.now() + 3_600_000 }),
		);
		await fixture.auth.credentials.reload();
		const [rowX, rowA, rowB] = fixture.store.listAuthCredentials("kilo");
		if (!rowX || !rowA || !rowB) throw new Error("missing kilo rows");

		const freshTokenA = jwt({ sub: SUB, org: "org-a", tag: "refreshed-a", exp: 4_102_444_800 });
		globalThis.fetch = (async () => {
			// Remove row X while row A's forced preflight is in flight, compacting
			// the live pool so row A moves from index 1 -> 0 and row B moves to index 1.
			await fixture.store.deleteAuthCredential(rowX.id, "logout");
			return Response.json({
				refresh_token: "rt-row-a-rotated",
				refresh_token_expires_in: 86_400,
				issued_tokens: [
					{
						access_token: freshTokenA,
						token_type: "Bearer",
						scope: "kilo-gateway:inference",
						audience: "kilo-gateway",
						expires_in: 3600,
					},
				],
			});
		}) as unknown as typeof fetch;

		const resolved = await fixture.auth.keys.getWithCredential("kilo", undefined, {
			forceRefresh: true,
			exactCredentialId: rowA.id,
		});
		expect(resolved?.credentialId).toBe(rowA.id);
		expect(resolved?.apiKey).toBe(freshTokenA);
	});
});
