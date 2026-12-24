import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type CredentialCipher,
	credentialVaultAvailable,
	CredentialVaultBlockedError,
	loadCredentialCipher,
} from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getAgentDbPath, getAgentDir, logger } from "@oh-my-pi/pi-utils";
import { openSqliteDatabase } from "@oh-my-pi/pi-utils/sqlite";
import { normalizeSecretId } from "./id";

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS user_secrets (
		id TEXT PRIMARY KEY,
		data TEXT NOT NULL,
		salt TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
`;
const META_COLUMNS = "id, created_at AS createdAt, updated_at AS updatedAt";

export interface StoredSecretMeta {
	id: string;
	createdAt: number;
	updatedAt: number;
}

const STORE_ERROR_MESSAGES = {
	exists: "A secret with the new ID already exists.",
	not_found: "Secret to rename was not found.",
	invalid_id: "Invalid secret ID.",
} as const;

export class SecretStoreError extends Error {
	constructor(readonly code: keyof typeof STORE_ERROR_MESSAGES) {
		super(STORE_ERROR_MESSAGES[code]);
		this.name = "SecretStoreError";
	}
}

interface SecretRow {
	data: string;
	salt: string | null;
}

async function resolveCipher(db: Database, explicit?: CredentialCipher): Promise<CredentialCipher | undefined> {
	if (explicit) return explicit;
	const hasSealed = db.query("SELECT 1 FROM user_secrets WHERE salt IS NOT NULL LIMIT 1").get() !== null;
	const encrypt = hasSealed || (await credentialVaultAvailable());
	if (!encrypt) return undefined;
	const cipher = await loadCredentialCipher({ create: !(hasSealed && process.platform === "linux") });
	if (process.platform === "linux" && hasSealed && !cipher) {
		throw new CredentialVaultBlockedError(
			"The Linux credential keyring does not hold the key for these encrypted secrets.",
		);
	}
	return cipher;
}

/**
 * Storage for user-named secrets in `agent.db`, sharing the OS keychain cipher
 * with auth credentials. Rows seal with AES-256-GCM when the OS vault is
 * available. A locked Linux keyring blocks saving rather than writing plaintext.
 */
export class UserSecretStore {
	readonly #db: Database;
	readonly #cipher: CredentialCipher | undefined;

	/** Why saving secret values is blocked, even though their metadata is readable. */
	readonly writeError: CredentialVaultBlockedError | undefined;

	private constructor(db: Database, cipher: CredentialCipher | undefined, writeError?: CredentialVaultBlockedError) {
		this.#db = db;
		this.#cipher = cipher;
		this.writeError = writeError;
	}

	/** Whether new writes are sealed with the OS keychain (or injected) AES-256-GCM cipher. */
	get encrypted(): boolean {
		return this.#cipher !== undefined;
	}

	static async open(agentDir = getAgentDir(), options: { cipher?: CredentialCipher } = {}): Promise<UserSecretStore> {
		const dbPath = getAgentDbPath(agentDir);
		fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
		return openSqliteDatabase(
			dbPath,
			async db => {
				try {
					fs.chmodSync(dbPath, 0o600);
				} catch {
					// Ignore chmod failures (e.g., Windows)
				}
				db.run(SCHEMA);
				try {
					return new UserSecretStore(db, await resolveCipher(db, options.cipher));
				} catch (error) {
					if (!(error instanceof CredentialVaultBlockedError)) throw error;
					return new UserSecretStore(db, undefined, error);
				}
			},
			{ recoverCorruption: true },
		);
	}

	listMeta(): StoredSecretMeta[] {
		return this.#db
			.query<StoredSecretMeta, []>(`SELECT ${META_COLUMNS} FROM user_secrets ORDER BY updated_at DESC, id ASC`)
			.all();
	}

	get(id: string): string | undefined {
		const row = this.#db.query<SecretRow, [string]>("SELECT data, salt FROM user_secrets WHERE id = ?").get(id);
		return row ? this.#openRow(row, id) : undefined;
	}

	has(id: string): boolean {
		return this.#db.query("SELECT 1 FROM user_secrets WHERE id = ?").get(id) !== null;
	}

	findIdByValue(value: string): string | undefined {
		const rows = this.#db.query<SecretRow & { id: string }, []>(
			"SELECT id, data, salt FROM user_secrets ORDER BY updated_at DESC, id ASC",
		);
		for (const row of rows.iterate()) {
			if (this.#openRow(row, row.id) === value) return row.id;
		}
		return undefined;
	}

	set(name: string, value: string): StoredSecretMeta {
		const id = normalizeSecretId(name);
		if (!id) throw new SecretStoreError("invalid_id");
		if (value.length === 0) throw new Error("A secret value cannot be empty.");
		if (this.writeError) throw this.writeError;
		const sealed = this.#cipher?.seal(value);
		const data = sealed ? sealed.data : value;
		const salt = sealed ? sealed.salt : null;
		const now = Date.now();
		return this.#db
			.query<StoredSecretMeta, [string, string, string | null, number, number]>(`
				INSERT INTO user_secrets (id, data, salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET data = excluded.data, salt = excluded.salt, updated_at = excluded.updated_at
				RETURNING ${META_COLUMNS}
			`)
			.get(id, data, salt, now, now)!;
	}

	delete(id: string): boolean {
		return this.#db.run("DELETE FROM user_secrets WHERE id = ?", [id]).changes > 0;
	}

	rename(oldId: string, newId: string): boolean {
		if (normalizeSecretId(newId) !== newId) throw new SecretStoreError("invalid_id");
		return this.#db
			.transaction(() => {
				if (!this.has(oldId)) throw new SecretStoreError("not_found");
				if (oldId === newId) return true;
				if (this.has(newId)) throw new SecretStoreError("exists");
				this.#db.run("UPDATE user_secrets SET id = ?, updated_at = ? WHERE id = ?", [newId, Date.now(), oldId]);
				return true;
			})
			.immediate();
	}

	close(): void {
		this.#db.close();
	}

	#openRow(row: SecretRow, id: string): string | undefined {
		if (row.salt === null) return row.data;
		if (!this.#cipher) {
			logger.warn(this.writeError?.message ?? "Could not decrypt stored named secret (OS keychain unavailable)", {
				id,
			});
			return undefined;
		}
		try {
			return this.#cipher.open({ data: row.data, salt: row.salt });
		} catch {
			logger.warn("Could not decrypt stored named secret", { id });
			return undefined;
		}
	}
}
