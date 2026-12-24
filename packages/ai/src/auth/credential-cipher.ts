/**
 * Encryption at rest for the credential store's `data` column.
 *
 * A 256-bit master key lives in the OS credential vault (macOS Keychain, Windows
 * Credential Manager, a Secret Service keyring on Linux). Every sealed row
 * carries its own random salt; HKDF-SHA256 derives that row's AES-256-GCM key and
 * nonce from the master key and the salt, so no key/nonce pair repeats. Hosts
 * without a vault (headless Linux, WSL, containers, macOS with `HOME` pointed away
 * from the login keychain) and macOS builds without a Team ID signature get no
 * cipher, and their credentials stay plaintext in the owner-only `agent.db`.
 *
 * Uses `node:crypto`: the SQLite store is synchronous and WebCrypto is not.
 *
 * @example
 * ```ts ignore
 * const cipher = await loadCredentialCipher({ create: true });
 * const sealed = cipher?.seal(JSON.stringify(credential));
 * const data = sealed && cipher?.open(sealed);
 * ```
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { linuxCredentialKey } from "@oh-my-pi/pi-natives";
import { acquireFileLock, type FileLockHandle, getBaseConfigRoot, isBunTestRuntime, logger } from "@oh-my-pi/pi-utils";

/** The master key's vault entry, shared by every agent dir and profile on this machine. */
const VAULT_ENTRY = { service: "sh.omp.agent", name: "credential-key" } as const;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HKDF_INFO = Buffer.from("omp credential v1");
/** Tests and the CLIs they spawn (which inherit `NODE_ENV=test`) never reach the real vault. */
const TEST_PROCESS = isBunTestRuntime() || Bun.env.NODE_ENV === "test" || Bun.env.BUN_ENV === "test";
/** `CS_OPS_TEAMID`: the running process's signing Team ID; fails with `ENOENT` when the signature has none. */
const CS_OPS_TEAMID = 14;

/** A sealed `data` column and the per-row salt it was sealed with, both base64. */
export interface SealedCredential {
	data: string;
	salt: string;
}

/** AES-256-GCM sealing of credential rows under one master key. */
export class CredentialCipher {
	readonly #key: Buffer;

	/** @throws {Error} when `masterKey` is not 32 bytes. */
	constructor(masterKey: Uint8Array) {
		if (masterKey.byteLength !== KEY_BYTES) throw new Error(`Credential master key must be ${KEY_BYTES} bytes`);
		this.#key = Buffer.from(masterKey);
	}

	/** Seal `plaintext` under a fresh salt. */
	seal(plaintext: string): SealedCredential {
		const salt = randomBytes(SALT_BYTES);
		const { key, nonce } = this.#derive(salt);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
		return { data: data.toString("base64"), salt: salt.toString("base64") };
	}

	/**
	 * The plaintext of a {@link seal}ed row.
	 * @throws {Error} when the row was sealed under another master key or altered.
	 */
	open(sealed: SealedCredential): string {
		const bytes = Buffer.from(sealed.data, "base64");
		if (bytes.length < TAG_BYTES) throw new Error("Sealed credential is truncated");
		const { key, nonce } = this.#derive(Buffer.from(sealed.salt, "base64"));
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
		return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)), decipher.final()]).toString(
			"utf8",
		);
	}

	#derive(salt: Buffer): { key: Buffer; nonce: Buffer } {
		const okm = Buffer.from(hkdfSync("sha256", this.#key, salt, HKDF_INFO, KEY_BYTES + NONCE_BYTES));
		return { key: okm.subarray(0, KEY_BYTES), nonce: okm.subarray(KEY_BYTES) };
	}
}

let unlocked: CredentialCipher | undefined;
let trusted: boolean | undefined;

/** The Linux keyring cannot safely supply or store the master key; do not write plaintext. */
export class CredentialVaultBlockedError extends Error {}

async function linuxKey(value?: string, options?: { replace: boolean }) {
	try {
		return await linuxCredentialKey(VAULT_ENTRY.service, VAULT_ENTRY.name, value, options?.replace);
	} catch (error) {
		throw new CredentialVaultBlockedError(
			error instanceof Error ? error.message : "The Linux credential keyring could not be accessed.",
			{ cause: error },
		);
	}
}

/**
 * Whether this process may reach the OS vault without a password dialog nobody
 * asked for. macOS grants a keychain item to the signer of the program that
 * stored it; an ad-hoc signed omp (every local build) has no signer, only a hash
 * that changes with each build, so each build would ask for the login password
 * again. Such builds leave the vault alone: they write credentials in plaintext
 * and read rows a signed build sealed as unopenable. Source runs execute signed
 * bun. Off macOS, or when the signature cannot be inspected, the vault is used.
 */
function vaultTrusted(): boolean {
	trusted ??= process.platform !== "darwin" || teamSigned();
	return trusted;
}

function teamSigned(): boolean {
	try {
		const libSystem = dlopen("libSystem.B.dylib", {
			csops: { args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
		});
		try {
			// An 8-byte blob header, then the NUL-terminated 10-character Team ID.
			const blob = new Uint8Array(64);
			return libSystem.symbols.csops(process.pid, CS_OPS_TEAMID, ptr(blob), blob.byteLength) === 0;
		} finally {
			libSystem.close();
		}
	} catch {
		return true;
	}
}

/**
 * Whether storing a vault entry can land without a dialog. macOS resolves the
 * user's keychains under `$HOME`; with HOME overridden (test harnesses spawning
 * the CLI, sandboxes) there is no default keychain, reads quietly find nothing,
 * and a store pops "Keychain Not Found" instead of failing.
 */
async function vaultWritable(): Promise<boolean> {
	if (process.platform !== "darwin") return true;
	return Bun.file(path.join(os.homedir(), "Library", "Keychains", "login.keychain-db")).exists();
}

/**
 * The cipher for the master key in the OS credential vault; with `create`, a
 * missing key is generated and stored first. Memoized once found. `undefined`
 * when the vault is unavailable or, without `create`, holds no key, or when
 * another process is still creating it. Test processes and
 * {@link vaultTrusted untrusted} builds get no cipher.
 * @throws {CredentialVaultBlockedError} when using the Linux keyring would be unsafe.
 */
export async function loadCredentialCipher(options: { create?: boolean } = {}): Promise<CredentialCipher | undefined> {
	if (unlocked) return unlocked;
	if (TEST_PROCESS || !vaultTrusted()) return undefined;
	try {
		const linux = process.platform === "linux" ? await linuxKey() : undefined;
		let stored = linux ? (linux.key ?? null) : await Bun.secrets.get(VAULT_ENTRY);
		if (stored === null && options.create && (linux?.available ?? (await vaultWritable()))) {
			stored = await createVaultKey();
		}
		if (stored === null) return undefined;
		const key = Buffer.from(stored, "base64");
		if (key.length !== KEY_BYTES) {
			if (linux) throw new CredentialVaultBlockedError("The Linux credential keyring holds an invalid master key.");
			logger.warn("The credential master key in the OS vault is malformed; credentials stay unencrypted", {
				service: VAULT_ENTRY.service,
				name: VAULT_ENTRY.name,
			});
			return undefined;
		}
		unlocked = new CredentialCipher(key);
		return unlocked;
	} catch (error) {
		if (process.platform === "linux") {
			if (error instanceof CredentialVaultBlockedError) throw error;
			throw new CredentialVaultBlockedError("Could not load the Linux credential master key.", { cause: error });
		}
		logger.debug("OS credential vault unavailable; credentials stay unencrypted", { error });
		return undefined;
	}
}

/**
 * Store a fresh master key in the vault unless another process stored one first;
 * the stored key, base64, or `null` when the creation lock cannot be taken.
 * Two first runs creating keys at once would each seal rows under a key the other
 * overwrote, so creation is serialized across processes by a file lock under the
 * base config root, which every profile and agent dir shares like the vault entry
 * does. Never a database lock: a vault call can wait on a keyring prompt for as
 * long as the user leaves it, and a write lock held that long blocks every other
 * omp (#21953).
 */
async function createVaultKey(): Promise<string | null> {
	const root = getBaseConfigRoot();
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	let lock: FileLockHandle;
	try {
		lock = await acquireFileLock(path.join(root, "credential-key"));
	} catch (error) {
		if (process.platform === "linux") throw error;
		logger.warn("Could not take the credential master key creation lock; credentials stay unencrypted", {
			error,
		});
		return null;
	}
	try {
		if (process.platform === "linux") {
			const stored = await linuxKey(randomBytes(KEY_BYTES).toString("base64"));
			if (stored.key === undefined) {
				throw new CredentialVaultBlockedError("The Linux credential keyring is no longer available.");
			}
			return stored.key;
		}
		const stored = await Bun.secrets.get(VAULT_ENTRY);
		if (stored !== null) return stored;
		await Bun.secrets.set({ ...VAULT_ENTRY, value: randomBytes(KEY_BYTES).toString("base64") });
		// Seal under what the vault returns, not what was handed to it.
		return await Bun.secrets.get(VAULT_ENTRY);
	} finally {
		lock.release();
	}
}

/**
 * Whether this host's OS vault can hold the master key without asking anyone.
 * Headless hosts (SSH sessions, CI, Linux without a display), tests and
 * {@link vaultTrusted untrusted} builds answer `false` without touching the vault.
 * @throws {CredentialVaultBlockedError} when the Linux keyring is locked or unresponsive.
 */
export async function credentialVaultAvailable(): Promise<boolean> {
	const env = Bun.env;
	const headless =
		Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT || env.CI) ||
		(process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY);
	if (TEST_PROCESS || headless || !vaultTrusted()) return false;
	if (process.platform === "linux") return (await linuxKey()).available;
	try {
		await Bun.secrets.get(VAULT_ENTRY);
		return true;
	} catch (error) {
		logger.debug("OS credential vault unavailable; new credentials stay unencrypted", { error });
		return false;
	}
}

/**
 * The master key in the OS vault, base64, for moving it to another machine
 * (`omp auth key`); `null` when the vault holds none.
 * @throws {Error} when the vault is unavailable, or in a test process.
 */
export async function readCredentialMasterKey(): Promise<string | null> {
	if (TEST_PROCESS) throw new Error("The OS credential vault is off limits to tests");
	return process.platform === "linux" ? ((await linuxKey()).key ?? null) : Bun.secrets.get(VAULT_ENTRY);
}

/**
 * Replace the master key in the OS vault and use it for the rest of this process.
 * `SqliteAuthCredentialStore.rekey` calls it before writing the re-sealed rows.
 * @throws {Error} when the vault is unavailable, or in a test process.
 */
export async function storeCredentialMasterKey(masterKey: Uint8Array): Promise<CredentialCipher> {
	if (TEST_PROCESS) throw new Error("The OS credential vault is off limits to tests");
	const cipher = new CredentialCipher(masterKey);
	const value = Buffer.from(masterKey).toString("base64");
	if (process.platform === "linux") {
		if ((await linuxKey(value, { replace: true })).key === undefined) {
			throw new CredentialVaultBlockedError("The Linux credential keyring is unavailable.");
		}
	} else {
		await Bun.secrets.set({ ...VAULT_ENTRY, value });
	}
	unlocked = cipher;
	return cipher;
}

/** The cipher an earlier {@link loadCredentialCipher} found in this process; lets synchronous openers read sealed rows. */
export function unlockedCredentialCipher(): CredentialCipher | undefined {
	return unlocked;
}
