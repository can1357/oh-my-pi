/**
 * Credential rows sealed under the OS-vault master key: secrets never reach the
 * `data` column in plaintext, plaintext rows stay readable, and the refresh
 * pipeline's compare-and-set still matches rows whose bytes change on every seal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import {
	SqliteAuthCredentialStore,
	type SqliteAuthCredentialStoreOptions,
	serializeCredential,
} from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER = "anthropic";
const login: AuthCredential = {
	type: "oauth",
	access: "ya29.secret-access",
	refresh: "1//secret-refresh",
	expires: 1,
	accountId: "109969486677617556451",
	email: "me@example.com",
};
const rotated: AuthCredential = { ...login, access: "ya29.rotated", refresh: "1//rotated" };

describe("sealed credential rows", () => {
	let dir: TempDir;
	let dbPath: string;
	const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(7));
	const foreignCipher = new vault.CredentialCipher(new Uint8Array(32).fill(9));

	const open = (options: SqliteAuthCredentialStoreOptions = {}) =>
		new SqliteAuthCredentialStore(new Database(dbPath), options);

	function rawRows(): Array<{ data: string; salt: string | null }> {
		using db = new Database(dbPath, { readonly: true });
		return db.query("SELECT data, salt FROM auth_credentials ORDER BY id").all() as Array<{
			data: string;
			salt: string | null;
		}>;
	}

	beforeEach(() => {
		dir = TempDir.createSync("pi-auth-sealed-");
		dbPath = path.join(dir.path(), "agent.db");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		dir.removeSync();
	});

	function storedIdentityKey(): string | null {
		using db = new Database(dbPath, { readonly: true });
		const row = db.query<{ identity_key: string | null }, []>("SELECT identity_key FROM auth_credentials").get();
		if (!row) throw new Error("expected one auth_credentials row, found none");
		return row.identity_key;
	}

	/** Seals `login` with no identity key recorded, like a row written before identity keys existed. */
	async function sealLoginWithoutIdentityKey(): Promise<string> {
		const sealing = open({ cipher, encrypt: true });
		await sealing.upsertAuthCredential(PROVIDER, login);
		sealing.close();
		const identityKey = storedIdentityKey();
		if (identityKey === null) throw new Error("upserting a login with an account id stored no identity key");
		using db = new Database(dbPath);
		db.run("UPDATE auth_credentials SET identity_key = NULL");
		return identityKey;
	}

	const UNOPENABLE_WARNING = "sealed under a master key";

	it("opens a sealed store without the unopenable-key warning and backfills its identity keys", async () => {
		const identityKey = await sealLoginWithoutIdentityKey();
		const warn = vi.spyOn(logger, "warn");
		vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);

		const store = await SqliteAuthCredentialStore.open(dbPath, { encrypt: true });
		expect(store.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([login]);
		store.close();

		expect(warn.mock.calls.filter(([message]) => String(message).includes(UNOPENABLE_WARNING))).toEqual([]);
		expect(storedIdentityKey()).toBe(identityKey);
	});

	it("keeps a peer's rewrite of a sealed row the backfill read before it", async () => {
		const staleIdentityKey = await sealLoginWithoutIdentityKey();
		let peerIdentityKey: string | null = null;
		// The backfill opens each row between reading it and writing its identity key: a peer commits there.
		const racingCipher = new (class extends vault.CredentialCipher {
			override open(sealed: vault.SealedCredential): string {
				const plaintext = super.open(sealed);
				if (peerIdentityKey === null) {
					const peer = open({ cipher, encrypt: true });
					const [stored] = peer.listAuthCredentials(PROVIDER);
					peer.updateAuthCredential(stored.id, {
						...login,
						accountId: "peer-account",
						email: "peer@example.com",
						access: "ya29.peer",
					});
					peer.close();
					peerIdentityKey = storedIdentityKey();
				}
				return plaintext;
			}
		})(new Uint8Array(32).fill(7));
		vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(racingCipher);

		const store = await SqliteAuthCredentialStore.open(dbPath, { encrypt: true });
		store.close();

		expect(peerIdentityKey).toEqual(expect.any(String));
		expect(peerIdentityKey).not.toBe(staleIdentityKey);
		expect(storedIdentityKey()).toBe(peerIdentityKey);
	});

	it("opens while a peer holds the write lock and backfills on the next open", async () => {
		const identityKey = await sealLoginWithoutIdentityKey();
		vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
		const writer = new Database(dbPath);
		writer.run("BEGIN IMMEDIATE");
		try {
			const store = await SqliteAuthCredentialStore.open(dbPath, { encrypt: true });
			expect(store.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([login]);
			store.close();
		} finally {
			writer.run("ROLLBACK");
			writer.close();
		}
		expect(storedIdentityKey()).toBeNull();

		(await SqliteAuthCredentialStore.open(dbPath, { encrypt: true })).close();
		expect(storedIdentityKey()).toBe(identityKey);
	});

	it("refuses new logins while the keyring is locked, but keeps a plaintext login's refreshed tokens", async () => {
		const plain = open();
		const [saved] = await plain.upsertAuthCredential(PROVIDER, login);
		plain.close();
		vi.spyOn(vault, "loadCredentialCipher").mockRejectedValue(new vault.CredentialVaultLockedError());

		const store = await SqliteAuthCredentialStore.open(dbPath, { encrypt: true });
		try {
			expect(() => store.upsertAuthCredential("perplexity", { type: "api_key", key: "pplx-new" })).toThrow(
				vault.CredentialVaultLockedError,
			);
			expect(store.listAuthCredentials("perplexity")).toEqual([]);
			store.updateAuthCredential(saved!.id, rotated);
			expect(store.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([rotated]);
		} finally {
			store.close();
		}
	});

	it("seals new rows, reads them back, and leaves earlier plaintext rows readable", async () => {
		const plain = open();
		await plain.upsertAuthCredential("perplexity", { type: "api_key", key: "pplx-plaintext" });
		plain.close();

		const sealing = open({ cipher, encrypt: true });
		await sealing.upsertAuthCredential(PROVIDER, login);
		expect(sealing.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([login]);
		expect(sealing.getApiKey("perplexity")).toBe("pplx-plaintext");
		sealing.close();

		const [plainRow, sealedRow] = rawRows();
		expect(plainRow!.salt).toBeNull();
		expect(sealedRow!.salt).not.toBeNull();
		expect(sealedRow!.data).not.toContain("secret");
		expect(sealedRow!.data).not.toContain("me@example.com");

		// Without the key the sealed login is skipped like a corrupt row; the rest still loads.
		const locked = open();
		expect(locked.listAuthCredentials().map(row => row.provider)).toEqual(["perplexity"]);
		locked.close();

		const otherKey = open({ cipher: foreignCipher });
		expect(otherKey.listAuthCredentials(PROVIDER)).toEqual([]);
		otherKey.close();
	});

	it("compare-and-sets a sealed row by its opened contents", async () => {
		const store = open({ cipher, encrypt: true });
		const [stored] = await store.upsertAuthCredential(PROVIDER, login);
		const expected = serializeCredential(PROVIDER, login)!.data;

		expect(store.tryUpdateAuthCredentialIfMatches(stored!.id, expected, rotated)).toBe(true);
		expect(store.listAuthCredentials(PROVIDER)[0]!.credential).toEqual(rotated);
		// A peer already rotated the row: the stale expectation must miss.
		expect(store.tryUpdateAuthCredentialIfMatches(stored!.id, expected, login)).toBe(false);
		expect(store.tryDisableAuthCredentialIfMatches(stored!.id, expected, "refresh failed")).toBe(false);

		const current = serializeCredential(PROVIDER, rotated)!.data;
		expect(store.tryDisableAuthCredentialIfMatches(stored!.id, current, "refresh failed")).toBe(true);
		expect(store.listAuthCredentials(PROVIDER)).toEqual([]);
		store.close();
	});

	it("auto keeps a plaintext store plaintext and an encrypted store encrypted", async () => {
		const plain = open({ cipher });
		await plain.upsertAuthCredential("perplexity", { type: "api_key", key: "pplx-plaintext" });
		await plain.unlock({ encrypt: "auto" });
		await plain.upsertAuthCredential("zai", { type: "api_key", key: "zai-plaintext" });
		plain.close();
		expect(rawRows().map(row => row.salt === null)).toEqual([true, true]);

		dir.removeSync();
		dir = TempDir.createSync("pi-auth-sealed-");
		dbPath = path.join(dir.path(), "agent.db");
		const sealing = open({ cipher, encrypt: true });
		await sealing.upsertAuthCredential(PROVIDER, login);
		sealing.close();
		const auto = open({ cipher });
		await auto.unlock({ encrypt: "auto" });
		await auto.upsertAuthCredential("perplexity", { type: "api_key", key: "pplx-new" });
		auto.close();
		expect(rawRows().map(row => row.salt === null)).toEqual([false, false]);
	});

	describe("in a session whose vault was locked at startup", () => {
		const live: AuthCredential = { ...login, expires: Date.now() + 3_600_000 };
		const refreshed: AuthCredential = { ...live, access: "ya29.refreshed", refresh: "1//refreshed" };
		let auth: AuthStorage;
		let nowMs: number;

		/** Starts the session without a key, then lets a peer that has it refresh the session's login. */
		async function loseLoginToPeer(): Promise<void> {
			const session = await SqliteAuthCredentialStore.open(dbPath, { encrypt: true });
			auth = new AuthStorage(session);
			await auth.credentials.set(PROVIDER, [live]);
			expect(await auth.keys.get(PROVIDER)).toBe("ya29.secret-access");
			const peer = open({ cipher, encrypt: true });
			peer.updateAuthCredential(peer.listAuthCredentials(PROVIDER)[0]!.id, refreshed);
			peer.close();
		}

		beforeEach(() => {
			nowMs = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => nowMs);
		});

		afterEach(() => {
			vi.useRealTimers();
			auth.close();
		});

		it("serves the login a peer sealed once the vault is unlocked, and seals its own writes from then on", async () => {
			const load = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
			await loseLoginToPeer();
			load.mockResolvedValue(cipher);

			expect(await auth.keys.get(PROVIDER)).toBe("ya29.refreshed");
			// Only `unlock` may create a key: a locked vault can look like an empty one.
			expect(load.mock.lastCall?.[0]?.create).toBeFalsy();

			await auth.credentials.set("zai", [{ type: "api_key", key: "zai-secret" }]);
			expect(rawRows().map(row => row.salt === null)).toEqual([false, false]);
		});

		it("reports an undecryptable login while the vault stays locked, and recovers after it opens", async () => {
			const load = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
			await loseLoginToPeer();

			const error = await auth.keys.getWithCredential(PROVIDER).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(AIError.SealedCredentialError);
			expect(await auth.keys.get(PROVIDER)).toBeUndefined();
			expect(auth.credentials.isSealed(PROVIDER)).toBe(true);
			expect(await auth.keys.getWithCredential("zai")).toBeUndefined();

			load.mockResolvedValue(cipher);
			nowMs += 60_000;
			expect(await auth.keys.get(PROVIDER)).toBe("ya29.refreshed");
			expect(auth.credentials.isSealed(PROVIDER)).toBe(false);
		});

		it("does not hang a request on an unanswered vault dialog, and adopts the key when it is answered", async () => {
			const load = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
			await loseLoginToPeer();
			const dialog = Promise.withResolvers<vault.CredentialCipher | undefined>();
			load.mockClear();
			load.mockReturnValue(dialog.promise);

			vi.useFakeTimers();
			const request = auth.keys.getWithCredential(PROVIDER).catch((caught: unknown) => caught);
			vi.advanceTimersByTime(60_000);
			vi.useRealTimers();
			expect(await request).toBeInstanceOf(AIError.SealedCredentialError);
			// The dialog is still open: a second request must not raise another.
			expect(await auth.keys.get(PROVIDER)).toBeUndefined();
			expect(load).toHaveBeenCalledTimes(1);

			dialog.resolve(cipher);
			await dialog.promise;
			expect(await auth.keys.get(PROVIDER)).toBe("ya29.refreshed");
		});

		it("reports a login sealed under another key as undecryptable", async () => {
			const load = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
			await loseLoginToPeer();
			load.mockResolvedValue(foreignCipher);

			const error = await auth.keys.getWithCredential(PROVIDER).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(AIError.SealedCredentialError);
		});
	});

	it("opting out writes plaintext but still opens rows sealed earlier", async () => {
		const sealing = open({ cipher, encrypt: true });
		await sealing.upsertAuthCredential(PROVIDER, login);
		sealing.close();

		const optedOut = open({ cipher });
		await optedOut.upsertAuthCredential("perplexity", { type: "api_key", key: "pplx-new" });
		expect(optedOut.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([login]);
		optedOut.close();

		expect(rawRows().map(row => row.salt === null)).toEqual([false, true]);
	});

	it("forcing encryption off unseals what the key opens, so later opens need no vault", async () => {
		const sealing = open({ cipher, encrypt: true });
		await sealing.upsertAuthCredential(PROVIDER, login);
		sealing.close();
		const foreign = open({ cipher: foreignCipher, encrypt: true });
		await foreign.upsertAuthCredential("perplexity", { type: "api_key", key: "pplx-foreign" });
		foreign.close();

		const optedOut = open({ cipher });
		await optedOut.unlock({ encrypt: false });
		optedOut.close();
		const [unsealed, stillSealed] = rawRows();
		expect(unsealed!.salt).toBeNull();
		expect(stillSealed!.salt).not.toBeNull();

		const vaultless = open();
		expect(vaultless.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([login]);
		vaultless.close();
	});
});
