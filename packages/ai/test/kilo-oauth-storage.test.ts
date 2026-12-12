import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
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

function jwt(claims: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.sig`;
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
		expectIdentities(`account:${SUB}`, `account:${SUB}|org:org-a`, `account:${SUB}|org:org-b`);
	});

	it("updates the same account+org row in place even when the email changes", async () => {
		await save("org-a", { orgId: "org-a" });
		await save("org-a-renewed", { orgId: "org-a", email: "other@example.com" });
		expectIdentities(`account:${SUB}|org:org-a`);
		const [row] = fixture.store.listAuthCredentials("kilo");
		expect(row?.credential).toMatchObject({ access: "access-org-a-renewed", email: "other@example.com" });
	});

	it("keeps a legacy refresh-less row separate from UTS rows", async () => {
		await save("legacy", { refresh: "", orgId: undefined });
		await save("personal");
		await save("org-a", { orgId: "org-a" });
		expectIdentities(`email:${EMAIL}`, `account:${SUB}`, `account:${SUB}|org:org-a`);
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

		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-1", now)).toEqual({
			state: "reserved",
		});
		// Unresolved reservation: the token may already be spent, never replay.
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-2", now)).toEqual({
			state: "blocked",
		});

		// A retry recorded by anyone but the reserving owner must not convert
		// the reservation: the guarded UPDATE only touches the owner's row.
		fixture.store.recordRefreshCheckpointRetry?.(row.id, fingerprint, "owner-2", 30_000, now);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-2", now)).toEqual({
			state: "blocked",
		});

		fixture.store.recordRefreshCheckpointRetry?.(row.id, fingerprint, "owner-1", 30_000, now);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-2", now + 1)).toEqual({
			state: "retry",
			retryAfterMs: 29_999,
		});
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-2", now + 30_000)).toEqual({
			state: "reserved",
		});

		fixture.store.blockRefreshCheckpoint?.(row.id, fingerprint);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-3", now + 60_000)).toEqual({
			state: "blocked",
		});
		// A blocked checkpoint must never convert back to a retry window.
		fixture.store.recordRefreshCheckpointRetry?.(row.id, fingerprint, "refresh", 30_000, now + 60_000);
		expect(fixture.store.reserveRefreshCheckpoint?.(row.id, fingerprint, "owner-3", now + 60_001)).toEqual({
			state: "blocked",
		});
	});
});

describe("kilo UTS refresh no-replay through AuthStorage", () => {
	const fixture = diskAuthFixture();
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("posts a 429-reserved token only after the retry window, then rotates and clears the checkpoint", async () => {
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

		using db = new Database(fixture.dbPath, { readonly: true });
		const checkpoint = db.query("SELECT COUNT(*) AS n FROM auth_refresh_checkpoints").get() as { n: number };
		expect(checkpoint.n).toBe(0);
	});
});
