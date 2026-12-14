import { afterEach, beforeEach, expect, it } from "bun:test";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
import { registrationIdentityHash, resolveCredentialIdentityKey } from "../src/auth/sqlite-credential-store";
import { saveChatGPTRegistration, selectChatGPTRegistration } from "../src/registry/oauth/openai-chatgpt-state";
import { diskAuthFixture } from "./helpers/uai1";

const provider = "openai-chatgpt";
const fixture = diskAuthFixture();
let dir: TempDir;
let originalDir: string;
beforeEach(() => {
	originalDir = getAgentDir();
	dir = TempDir.createSync();
	setAgentDir(dir.path());
});
afterEach(() => {
	setAgentDir(originalDir);
	dir.removeSync();
});

async function registrations() {
	const first = {
		type: "oauth" as const,
		clientId: "first",
		issuer: "https://auth.openai.com",
		subject: "person",
		email: "person@example.test",
		access: "first-access",
		refresh: "first-refresh",
		expires: Date.now() + 3_600_000,
	};
	const second = { ...first, clientId: "second", access: "second-access", refresh: "second-refresh" };
	await fixture.auth.credentials.set(provider, [first, second]);
	await saveChatGPTRegistration(first);
	await saveChatGPTRegistration(second);
	await selectChatGPTRegistration(first);
	return { first, second };
}

it("checks a prospective registration without binding or migrating the session", async () => {
	const { first, second } = await registrations();
	const { auth, store } = fixture;
	const hash = registrationIdentityHash(provider, second)!;
	const options = { sessionId: "prospective", prospectiveRegistration: { hash } };
	expect(auth.keys.source(provider, options)).toEqual({ kind: "oauth", concrete: true });
	expect(store.getCacheStrict(`session:binding:${provider}:prospective`)).toBeNull();
	expect(await auth.keys.get(provider, "prospective")).toBe("first-access");
	expect(auth.keys.source(provider, options)).toBeUndefined();
	expect(await auth.keys.get(provider, "prospective")).toBe("first-access");

	const lease = auth.sessions.restrict(provider, "restricted-probe", [resolveCredentialIdentityKey(provider, first)!]);
	expect(
		auth.keys.source(provider, { sessionId: "restricted-probe", prospectiveRegistration: { hash } }),
	).toBeUndefined();
	auth.sessions.unrestrict(provider, "restricted-probe", lease);
	auth.keys.setConfig(provider, "configured-key");
	expect(auth.keys.source(provider, { prospectiveRegistration: { hash } })).toBeUndefined();
});

it("inherits the original registration without substituting a child binding or bypassing restrictions", async () => {
	const { first, second } = await registrations();
	const { auth, store } = fixture;
	expect(await auth.keys.get(provider, "parent")).toBe("first-access");
	await selectChatGPTRegistration(second);
	expect(await auth.keys.get(provider, "existing-child")).toBe("second-access");
	auth.sessions.inherit("parent", "existing-child");
	expect(await auth.keys.get(provider, "existing-child")).toBe("second-access");
	auth.sessions.inherit("parent", "child", () => true);
	expect(await auth.keys.get(provider, "child")).toBe("first-access");
	auth.sessions.restrict(provider, "restricted-child", []);
	auth.sessions.inherit("parent", "restricted-child");
	await expect(auth.keys.get(provider, "restricted-child")).rejects.toThrow();

	const firstRow = store
		.listAuthCredentials(provider)
		.find(row => row.credential.type === "oauth" && row.credential.clientId === "first")!;
	await store.deleteAuthCredential(firstRow.id, "removed");
	await auth.credentials.reload();
	expect(auth.sessions.registrationHash(provider, "parent")).toBe(registrationIdentityHash(provider, first));
	auth.sessions.inherit("parent", "missing-child");
	await expect(auth.keys.get(provider, "missing-child")).rejects.toThrow();
	expect(await auth.keys.get(provider, "existing-child")).toBe("second-access");
	await auth.credentials.remove(provider);
	auth.sessions.inherit("parent", "empty-pool-child");
	await auth.credentials.upsert(provider, second);
	await expect(auth.keys.get(provider, "empty-pool-child")).rejects.toThrow();
});

it("retains a registration binding across cache cleanup and credential invalidation", async () => {
	const { first, second } = await registrations();
	const { auth, store, dbPath } = fixture;
	expect(await auth.keys.get(provider, "durable")).toBe("first-access");
	expect(
		auth.sessions.pin(provider, "old-resume", {
			registrationHash: registrationIdentityHash(provider, first)!,
			restoredAtMs: 1,
		}),
	).toBe(true);
	await selectChatGPTRegistration(second);
	await auth.credentials.upsert(provider, first);
	expect(await auth.keys.get(provider, "durable")).toBe("first-access");
	store.setCache("session:sticky:other:expired", "old", 1);
	store.cleanExpiredCache();
	await auth.credentials.reload();
	const reopened = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
	try {
		await reopened.credentials.reload();
		expect(store.getCache("session:sticky:other:expired")).toBeNull();
		expect(await reopened.keys.get(provider, "durable")).toBe("first-access");
		expect(await reopened.keys.get(provider, "old-resume")).toBe("first-access");
	} finally {
		reopened.close();
	}
});

it("fails closed on binding read and write failures without disabling the login", async () => {
	await registrations();
	const { auth, store } = fixture;
	const read = store.getCacheStrict.bind(store);
	const insert = store.getOrInsertCache.bind(store);
	try {
		store.getCacheStrict = () => {
			throw new Error("synthetic read failure");
		};
		await expect(auth.keys.get(provider, "read-failure")).rejects.toThrow();
		store.getCacheStrict = read;
		store.getOrInsertCache = () => {
			throw new Error("synthetic write failure");
		};
		await expect(auth.keys.get(provider, "write-failure")).rejects.toThrow();
		store.getOrInsertCache = insert;
		expect(await auth.keys.get(provider, "read-failure")).toBe("first-access");
		expect(await auth.keys.get(provider, "write-failure")).toBe("first-access");
	} finally {
		store.getCacheStrict = read;
		store.getOrInsertCache = insert;
	}
});

it("uses the durable winner when another store binds during the first selection", async () => {
	const { second } = await registrations();
	const { auth, store, dbPath } = fixture;
	const competing = await SqliteAuthCredentialStore.open(dbPath);
	const insert = store.getOrInsertCache.bind(store);
	const identity = resolveCredentialIdentityKey(provider, second)!;
	try {
		store.getOrInsertCache = (key, value, expiry) => {
			competing.getOrInsertCache(
				key,
				JSON.stringify({
					type: "oauth",
					index: 1,
					registrationIdentity: identity,
					lastUsedAtMs: Date.now(),
				}),
				expiry,
			);
			return insert(key, value, expiry);
		};
		const bearer = await auth.keys.get(provider, "race").catch(() => undefined);
		expect(bearer).not.toBe("first-access");
		store.getOrInsertCache = insert;
		const reopened = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		try {
			await reopened.credentials.reload();
			expect(await reopened.keys.get(provider, "race")).toBe("second-access");
		} finally {
			reopened.close();
		}
	} finally {
		store.getOrInsertCache = insert;
		competing.close();
	}
});

it("does not replace a competing binding while restoring a transcript", async () => {
	const { first, second } = await registrations();
	const { auth, store, dbPath } = fixture;
	const competing = await SqliteAuthCredentialStore.open(dbPath);
	const insert = store.getOrInsertCache.bind(store);
	try {
		store.getOrInsertCache = (key, value, expiry) => {
			competing.getOrInsertCache(
				key,
				JSON.stringify({
					type: "oauth",
					index: 1,
					registrationIdentity: resolveCredentialIdentityKey(provider, second),
					lastUsedAtMs: Date.now(),
				}),
				expiry,
			);
			return insert(key, value, expiry);
		};
		expect(
			auth.sessions.pin(provider, "restore-race", {
				registrationHash: registrationIdentityHash(provider, first)!,
				restoredAtMs: 1,
			}),
		).toBe(false);
		expect(await auth.keys.get(provider, "restore-race")).toBe("second-access");
	} finally {
		store.getOrInsertCache = insert;
		competing.close();
	}
});

it("keeps the competing winner when inheriting a registration", async () => {
	const { second } = await registrations();
	const { auth, store, dbPath } = fixture;
	expect(await auth.keys.get(provider, "source")).toBe("first-access");
	const competing = await SqliteAuthCredentialStore.open(dbPath);
	const insert = store.getOrInsertCache.bind(store);
	try {
		store.getOrInsertCache = (key, value, expiry) => {
			competing.getOrInsertCache(
				key,
				JSON.stringify({
					type: "oauth",
					index: 1,
					registrationIdentity: resolveCredentialIdentityKey(provider, second),
					lastUsedAtMs: Date.now(),
				}),
				expiry,
			);
			return insert(key, value, expiry);
		};
		expect(auth.sessions.inherit("source", "inherit-race")).toBe(0);
		expect(await auth.keys.get(provider, "inherit-race")).toBe("second-access");
	} finally {
		store.getOrInsertCache = insert;
		competing.close();
	}
});

it("migrates legacy stickies without replacing a concurrent durable binding", async () => {
	const { first, second } = await registrations();
	const { auth, store, dbPath } = fixture;
	store.setCache(
		`session:sticky:${provider}:migration-race`,
		JSON.stringify({
			type: "oauth",
			index: 0,
			registrationIdentity: resolveCredentialIdentityKey(provider, first),
			lastUsedAtMs: Date.now(),
		}),
		Math.floor(Date.now() / 1000) + 3600,
	);
	const competing = await SqliteAuthCredentialStore.open(dbPath);
	const insert = store.getOrInsertCache.bind(store);
	try {
		store.getOrInsertCache = (key, value, expiry) => {
			competing.getOrInsertCache(
				key,
				JSON.stringify({
					type: "oauth",
					index: 1,
					registrationIdentity: resolveCredentialIdentityKey(provider, second),
					lastUsedAtMs: Date.now(),
				}),
				expiry,
			);
			return insert(key, value, expiry);
		};
		expect(await auth.keys.get(provider, "migration-race")).toBe("second-access");
	} finally {
		store.getOrInsertCache = insert;
		competing.close();
	}
});
