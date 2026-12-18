import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import {
	type AuthCredentialStore,
	AuthStorage,
	type AuthStorageOptions,
	type OAuthCredential,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

interface AuthFixture {
	dbPath: string;
	store: SqliteAuthCredentialStore;
	auth: AuthStorage;
}

/**
 * A fresh auth store per test, in memory. `disk: true` keeps it in a temp file instead, for a test that reads
 * `dbPath` through a second connection.
 */
export function authFixture({ disk = false, ...options }: AuthStorageOptions & { disk?: boolean } = {}): AuthFixture {
	let dir: TempDir | undefined;
	let fixture: AuthFixture | undefined;
	beforeEach(async () => {
		if (disk) dir = await TempDir.create();
		const dbPath = dir ? dir.join("agent.db") : ":memory:";
		const store = await SqliteAuthCredentialStore.open(dbPath);
		fixture = { dbPath, store, auth: new AuthStorage(store, options) };
	});
	afterEach(async () => {
		fixture?.auth.close();
		fixture = undefined;
		await dir?.remove();
		dir = undefined;
	});
	return {
		get dbPath() {
			return fixture!.dbPath;
		},
		get store() {
			return fixture!.store;
		},
		get auth() {
			return fixture!.auth;
		},
	};
}

export function oauthCredential(id: string | number, overrides: Partial<OAuthCredential> = {}): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 3_600_000,
		...overrides,
	};
}

export function createLegacyCredentialSchema(
	db: Database,
	version: number | null,
	options: { salt?: boolean; modernDefaults?: boolean } = {},
): void {
	if (version !== null) {
		db.run(`
			CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
			INSERT INTO auth_schema_version (id, version) VALUES (1, ${version});
		`);
	}
	const disabled = version === null ? "disabled INTEGER NOT NULL DEFAULT 0" : "disabled_cause TEXT DEFAULT NULL";
	const identity = version !== null && version >= 3 ? "identity_key TEXT DEFAULT NULL," : "";
	const salt = options.salt ? "salt TEXT DEFAULT NULL," : "";
	const timestamp = options.modernDefaults ? "CAST(strftime('%s','now') AS INTEGER)" : "unixepoch()";
	db.run(`
		CREATE TABLE auth_credentials (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			provider TEXT NOT NULL,
			credential_type TEXT NOT NULL,
			data TEXT NOT NULL,
			${disabled},
			${identity}
			${salt}
			created_at INTEGER NOT NULL DEFAULT (${timestamp}),
			updated_at INTEGER NOT NULL DEFAULT (${timestamp})
		);
	`);
}

export function authSchemaVersion(db: Database): number | undefined {
	return db.query<{ version: number }, []>("SELECT version FROM auth_schema_version WHERE id = 1").get()?.version;
}

interface CacheEntry {
	value: string;
	expiresAtSec: number;
}

export interface SeededAuthStore extends AuthCredentialStore {
	cache: Map<string, CacheEntry>;
}

export function seededAuthStore(
	rows: StoredAuthCredential[] = [],
	overrides: Partial<AuthCredentialStore> = {},
): SeededAuthStore {
	const cache = new Map<string, CacheEntry>();
	return {
		cache,
		close() {},
		listAuthCredentials: provider => rows.filter(row => provider === undefined || row.provider === provider),
		updateAuthCredential() {},
		deleteAuthCredential: async () => false,
		tryDisableAuthCredentialIfMatches: () => false,
		replaceAuthCredentials: async () => rows,
		upsertAuthCredential: async () => rows,
		async deleteAuthCredentials() {},
		getCache(key) {
			const entry = cache.get(key);
			return entry && entry.expiresAtSec * 1000 > Date.now() ? entry.value : null;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {},
		...overrides,
	};
}
