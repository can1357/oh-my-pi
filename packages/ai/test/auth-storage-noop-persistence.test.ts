import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { authFixture } from "./helpers/uai1";

const PROVIDER = "unit-noop-persist-oauth";
const SOURCE = "auth-storage-noop-persistence-test";
const STICKY_KEY_PREFIX = `session:sticky:${PROVIDER}:`;

function farExpiry(): number {
	return Date.now() + 60 * 60_000;
}

describe("AuthStorage skips no-op agent.db writes", () => {
	const fixture = authFixture();
	let minted = 0;
	beforeEach(() => {
		minted = 0;
		registerOAuthProvider({
			id: PROVIDER,
			name: "No-op Persist Unit",
			sourceId: SOURCE,
			async login() {
				return { access: "login", refresh: "login", expires: farExpiry() };
			},
			async refreshToken(credentials) {
				minted += 1;
				return { ...credentials, access: `minted-${minted}`, refresh: `refresh-${minted}`, expires: farExpiry() };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		unregisterOAuthProviders(SOURCE);
	});

	describe("read through a second connection", () => {
		// The row's write stamp and the change counter are read and rewritten through other connections, so this test
		// keeps the store in a file.
		const fixture = authFixture({ disk: true });

		/** Reads the cross-process change counter and the row's write stamp through a separate connection. */
		function readPersistedState(id: number): { revision: number; updatedAt: number; data: string } {
			using db = new Database(fixture.dbPath, { readonly: true });
			const revision = db.query<{ revision: number }, []>("SELECT revision FROM auth_change_revision").get();
			const row = db
				.query<{ updated_at: number; data: string }, [number]>(
					"SELECT updated_at, data FROM auth_credentials WHERE id = ?",
				)
				.get(id);
			if (!revision || !row) throw new Error("expected persisted credential state");
			return { revision: revision.revision, updatedAt: row.updated_at, data: row.data };
		}

		test("resolving an unchanged token leaves the credential row and revision untouched; a real refresh bumps both", async () => {
			await fixture.auth.credentials.set(PROVIDER, {
				type: "oauth",
				access: "cached-access",
				refresh: "cached-refresh",
				expires: farExpiry(),
			});
			const [row] = fixture.store.listAuthCredentials(PROVIDER);
			if (!row) throw new Error("expected stored OAuth row");
			// Backdate the write stamp so a same-second rewrite is still observable.
			using writer = new Database(fixture.dbPath);
			writer.run("UPDATE auth_credentials SET updated_at = 1 WHERE id = ?", [row.id]);
			await fixture.auth.credentials.reload();
			const before = readPersistedState(row.id);

			expect(await fixture.auth.keys.get(PROVIDER, "session-a")).toBe("cached-access");
			expect(await fixture.auth.keys.get(PROVIDER, "session-b")).toBe("cached-access");
			expect(minted).toBe(0);
			expect(readPersistedState(row.id)).toEqual(before);

			expect(await fixture.auth.keys.get(PROVIDER, "session-c", { forceRefresh: true })).toBe("minted-1");
			const after = readPersistedState(row.id);
			expect(after.revision).toBeGreaterThan(before.revision);
			expect(after.updatedAt).toBeGreaterThan(1);
			expect(JSON.parse(after.data)).toMatchObject({ access: "minted-1", refresh: "refresh-1" });
		});
	});

	test("repeated requests in one session rewrite the persisted sticky only after the persist window", async () => {
		await fixture.auth.credentials.set(PROVIDER, {
			type: "oauth",
			access: "cached-access",
			refresh: "cached-refresh",
			expires: farExpiry(),
		});
		const sessionId = "sticky-session";
		const persistedLastUsed = (): unknown => {
			const raw = fixture.store.getCache(`${STICKY_KEY_PREFIX}${sessionId}`);
			return raw ? JSON.parse(raw).lastUsedAtMs : undefined;
		};

		const t0 = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(t0);
		await fixture.auth.keys.get(PROVIDER, sessionId);
		expect(persistedLastUsed()).toBe(t0);

		now.mockReturnValue(t0 + 30_000);
		await fixture.auth.keys.get(PROVIDER, sessionId);
		expect(persistedLastUsed()).toBe(t0);
		// Routing still sees the exact last use; only the persisted copy lags.
		expect(fixture.auth.oauth.accounts(PROVIDER, sessionId).find(account => account.active)?.lastUsedAtMs).toBe(
			t0 + 30_000,
		);

		now.mockReturnValue(t0 + 61_000);
		await fixture.auth.keys.get(PROVIDER, sessionId);
		expect(persistedLastUsed()).toBe(t0 + 61_000);
	});

	test("selection with recordAffinity false persists no sticky for OAuth or API-key credentials", async () => {
		const apiKeyProvider = "unit-noop-persist-key";
		await fixture.auth.credentials.set(PROVIDER, {
			type: "oauth",
			access: "cached-access",
			refresh: "cached-refresh",
			expires: farExpiry(),
		});
		await fixture.auth.credentials.set(apiKeyProvider, { type: "api_key", key: "stored-key" });

		expect(await fixture.auth.keys.get(PROVIDER, "probe", { recordAffinity: false })).toBe("cached-access");
		expect(await fixture.auth.keys.get(apiKeyProvider, "probe", { recordAffinity: false })).toBe("stored-key");
		expect(fixture.store.getCache(`${STICKY_KEY_PREFIX}probe`)).toBeNull();
		expect(fixture.store.getCache(`session:sticky:${apiKeyProvider}:probe`)).toBeNull();
	});
});
