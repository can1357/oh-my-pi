/**
 * AgentStorage shares agent.db with the auth store and must salvage too: a corrupt agent.db is quarantined, and
 * its provider credentials must come back or workers fail with "No API key for provider" (2026-10-26 incident).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { SqliteAuthCredentialStore, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { AgentStorage } from "../src/session/agent-storage";
import { readTableSql } from "./helpers/sqlite-inspect";

let dir: TempDir;
let dbPath: string;
beforeEach(() => {
	dir = TempDir.createSync("@omp-auth-salvage-");
	dbPath = dir.join("agent.db");
	vi.spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => {
	AgentStorage.close();
	vi.restoreAllMocks();
	dir.removeSync();
});

const KEYS: Record<string, string> = { deepseek: "sk-deepseek", cerebras: "csk-cerebras", inception: "sk-inception" };
const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(7));
const inAMinute = () => Math.floor(Date.now() / 1000) + 60;

async function seedStore(withCipher?: vault.CredentialCipher): Promise<void> {
	const db = new Database(dbPath);
	const store = new SqliteAuthCredentialStore(db, { cipher: withCipher, encrypt: withCipher !== undefined });
	for (const provider in KEYS) await store.saveApiKey(provider, KEYS[provider]!);
	db.run("PRAGMA wal_checkpoint(TRUNCATE)"); // fold the WAL into the main file the fixtures patch
	store.close();
}

/** Overwrites the database file through `mutate(bytes, pageSize)`. */
function patchFile(mutate: (bytes: Buffer, pageSize: number) => void): void {
	const bytes = fs.readFileSync(dbPath);
	mutate(bytes, bytes.readUInt16BE(16));
	fs.writeFileSync(dbPath, bytes);
}

const storedKeys = (rows: StoredAuthCredential[]) =>
	Object.fromEntries(rows.map(({ provider, credential }) => [provider, "key" in credential && credential.key]));

test("metadata and cache never unlock auth; first concurrent credential reads unlock sealed rows once", async () => {
	await seedStore(cipher);
	const load = vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
	const unlock = vi.spyOn(SqliteAuthCredentialStore.prototype, "unlock");
	const storage = await AgentStorage.open(dbPath);
	expect(storage.getSettings()).toBeNull();
	storage.setCache("cached", "value", inAMinute());
	expect(unlock).not.toHaveBeenCalled();
	expect(load).not.toHaveBeenCalled();

	const [all, one] = await Promise.all([storage.listAuthCredentials(), storage.listAuthCredentials("deepseek")]);
	expect(storedKeys(all)).toEqual(KEYS);
	expect(storedKeys(one)).toEqual({ deepseek: KEYS.deepseek });
	expect(unlock).toHaveBeenCalledTimes(1);
	expect(load).toHaveBeenCalledTimes(1);
	expect(storage.getCache("cached")).toBe("value");
});

test("failed credential unlock leaves the borrowed metadata connection usable and can retry", async () => {
	await seedStore();
	const unlock = vi.spyOn(SqliteAuthCredentialStore.prototype, "unlock");
	unlock.mockRejectedValueOnce(new Error("Vault down"));
	const storage = await AgentStorage.open(dbPath);

	await expect(storage.listAuthCredentials()).rejects.toThrow("Vault down");
	storage.setCache("cached", "value", inAMinute());
	expect(storage.getCache("cached")).toBe("value");
	expect(storedKeys(await storage.listAuthCredentials())).toEqual(KEYS);
	expect(unlock).toHaveBeenCalledTimes(2);
});

test("closing AgentStorage during unlock prevents the old credential read from succeeding", async () => {
	await seedStore();
	const started = Promise.withResolvers<void>();
	const unlocked = Promise.withResolvers<void>();
	vi.spyOn(SqliteAuthCredentialStore.prototype, "unlock").mockImplementationOnce(() => {
		started.resolve();
		return unlocked.promise;
	});
	const read = (await AgentStorage.open(dbPath)).listAuthCredentials();
	await started.promise;
	AgentStorage.close();
	unlocked.resolve();

	await expect(read).rejects.toThrow("AgentStorage is closed");
	expect(storedKeys(await (await AgentStorage.open(dbPath)).listAuthCredentials())).toEqual(KEYS);
});

test("fresh metadata access does not create credential tables", async () => {
	const storage = await AgentStorage.open(dbPath);
	storage.recordModelUsage("test/model");
	expect(storage.getModelUsageOrder()).toEqual(["test/model"]);
	expect(readTableSql(dbPath, "auth_credentials")).toBeNull();
});

describe("AgentStorage quarantine salvage", () => {
	// Page 1 declares one page more than the file holds: every statement fails though the rows are intact.
	test("credentials survive a store whose header page count is torn", async () => {
		await seedStore();
		patchFile((bytes, pageSize) => bytes.writeUInt32BE(bytes.length / pageSize + 1, 28));
		const [storage, concurrent] = await Promise.all([AgentStorage.open(dbPath), AgentStorage.open(dbPath)]);
		expect(concurrent).toBe(storage);
		expect(storedKeys(await storage.listAuthCredentials())).toEqual(KEYS);
	});

	test("lazy reads leave a live database in place; the auth opener can still recover it", async () => {
		await seedStore(cipher);
		const db = new Database(dbPath, { readonly: true });
		const { rootpage } = db
			.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_schema WHERE name = 'auth_schema_version'")
			.get()!;
		db.close();
		// Invalid b-tree page type on the auth schema table; all non-auth pages remain readable.
		patchFile((bytes, pageSize) => bytes.writeUInt8(0xff, (rootpage - 1) * pageSize));
		vi.spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
		const storage = await AgentStorage.open(dbPath);
		storage.recordModelUsage("old/model");

		await expect(storage.listAuthCredentials()).rejects.toThrow(/corrupt|malformed/i);
		expect(storage.getModelUsageOrder()).toEqual(["old/model"]);
		expect(fs.readdirSync(dir.path()).filter(name => name.includes(".corrupt-"))).toEqual([]);

		const owner = await SqliteAuthCredentialStore.open(dbPath, { encrypt: false });
		expect(storedKeys(owner.listAuthCredentials())).toEqual(KEYS);
		storage.recordModelUsage("recovered/model");
		expect(storage.getModelUsageOrder()).toEqual(["recovered/model"]);
		owner.close();
	});
});
