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
import { getBaseConfigRoot, isBunTestRuntime, logger, withFileLock } from "@oh-my-pi/pi-utils";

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
	readonly #fallback: Buffer | undefined;

	/** @throws {Error} when either key is not 32 bytes. */
	constructor(masterKey: Uint8Array, fallbackKey?: Uint8Array) {
		if (masterKey.byteLength !== KEY_BYTES || (fallbackKey && fallbackKey.byteLength !== KEY_BYTES)) {
			throw new Error(`Credential master key must be ${KEY_BYTES} bytes`);
		}
		this.#key = Buffer.from(masterKey);
		this.#fallback = fallbackKey && Buffer.from(fallbackKey);
	}

	/** Seal `plaintext` under a fresh salt. */
	seal(plaintext: string): SealedCredential {
		const salt = randomBytes(SALT_BYTES);
		const { key, nonce } = this.#derive(this.#key, salt);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
		return { data: data.toString("base64"), salt: salt.toString("base64") };
	}

	/**
	 * The plaintext of a {@link seal}ed row.
	 * @throws {Error} when the row was sealed under another master key or altered.
	 */
	open(sealed: SealedCredential): string {
		try {
			return this.#open(sealed, this.#key);
		} catch (error) {
			if (!this.#fallback) throw error;
			return this.#open(sealed, this.#fallback);
		}
	}

	#open(sealed: SealedCredential, masterKey: Buffer): string {
		const bytes = Buffer.from(sealed.data, "base64");
		if (bytes.length < TAG_BYTES) throw new Error("Sealed credential is truncated");
		const { key, nonce } = this.#derive(masterKey, Buffer.from(sealed.salt, "base64"));
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
		return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)), decipher.final()]).toString(
			"utf8",
		);
	}

	#derive(masterKey: Buffer, salt: Buffer): { key: Buffer; nonce: Buffer } {
		const okm = Buffer.from(hkdfSync("sha256", masterKey, salt, HKDF_INFO, KEY_BYTES + NONCE_BYTES));
		return { key: okm.subarray(0, KEY_BYTES), nonce: okm.subarray(KEY_BYTES) };
	}
}

let unlocked: CredentialCipher | undefined;
let trusted: boolean | undefined;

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

interface VaultKeys {
	current: string;
	pending?: string;
}

async function readVaultKeys(): Promise<VaultKeys | null> {
	const stored = await Bun.secrets.get(VAULT_ENTRY);
	if (stored === null) return null;
	// A staged rotation stores both keys in one vault entry so either set of
	// rows is readable if the process stops before or after the SQLite commit.
	if (!stored.startsWith("{")) return { current: stored };
	const value: unknown = JSON.parse(stored);
	if (
		!value ||
		typeof value !== "object" ||
		!("current" in value) ||
		typeof value.current !== "string" ||
		!("pending" in value) ||
		typeof value.pending !== "string"
	) {
		throw new Error("The credential master key in the OS vault is malformed");
	}
	return { current: value.current, pending: value.pending };
}

function cipherFromKeys(keys: VaultKeys): CredentialCipher {
	return keys.pending
		? new CredentialCipher(Buffer.from(keys.pending, "base64"), Buffer.from(keys.current, "base64"))
		: new CredentialCipher(Buffer.from(keys.current, "base64"));
}

async function withVaultKeyLock<T>(fn: () => Promise<T>): Promise<T> {
	// The vault entry is shared across profiles; its lock must be too. Vault
	// prompts may stall key changes, but must never pin an agent.db writer.
	const root = getBaseConfigRoot();
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	return withFileLock(path.join(root, "credential-key"), fn);
}

async function tryReadVaultKeys(): Promise<VaultKeys | null | undefined> {
	try {
		return await readVaultKeys();
	} catch (error) {
		logger.debug("OS credential vault unavailable; credentials stay unencrypted", { error });
		return undefined;
	}
}

async function createVaultKeys(): Promise<VaultKeys | null | undefined> {
	const existing = await tryReadVaultKeys();
	if (existing !== null) return existing;
	try {
		await Bun.secrets.set({ ...VAULT_ENTRY, value: randomBytes(KEY_BYTES).toString("base64") });
	} catch (error) {
		logger.debug("OS credential vault unavailable; credentials stay unencrypted", { error });
		return undefined;
	}
	// Seal under what the vault returns, not what was handed to it.
	return tryReadVaultKeys();
}

/**
 * The cipher for the master key in the OS credential vault; with `create`, a
 * missing key is generated and stored first. Memoized once found. `undefined`
 * when the vault is unavailable or, without `create`, holds no key. Creation is
 * serialized across processes without locking their SQLite databases. Test
 * processes and {@link vaultTrusted untrusted} builds get no cipher.
 */
export async function loadCredentialCipher(options: { create?: boolean } = {}): Promise<CredentialCipher | undefined> {
	if (unlocked) return unlocked;
	if (TEST_PROCESS || !vaultTrusted()) return undefined;
	let keys = await tryReadVaultKeys();
	if (keys === null && options.create && (await vaultWritable())) {
		keys = await withVaultKeyLock(createVaultKeys);
	}
	if (!keys) return undefined;
	try {
		unlocked ??= cipherFromKeys(keys);
		return unlocked;
	} catch (error) {
		logger.warn("The credential master key in the OS vault is malformed; credentials stay unencrypted", {
			service: VAULT_ENTRY.service,
			name: VAULT_ENTRY.name,
			error,
		});
		return undefined;
	}
}

/**
 * Whether this host's OS vault can hold the master key without asking anyone:
 * a read of the (possibly missing) entry, which never prompts, must succeed.
 * Headless hosts (SSH sessions, CI, Linux without a display), tests and
 * {@link vaultTrusted untrusted} builds answer `false` without touching the vault.
 */
export async function credentialVaultAvailable(): Promise<boolean> {
	const env = Bun.env;
	const headless =
		Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT || env.CI) ||
		(process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY);
	if (TEST_PROCESS || headless || !vaultTrusted()) return false;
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
 * @throws {Error} when the vault is unavailable, a rotation is pending, or in a test process.
 */
export async function readCredentialMasterKey(): Promise<string | null> {
	if (TEST_PROCESS) throw new Error("The OS credential vault is off limits to tests");
	const keys = await readVaultKeys();
	if (keys?.pending) throw new Error("Finish the pending credential key rotation before exporting the key");
	return keys?.current ?? null;
}

/**
 * Stage `masterKey` alongside the current vault key, run the synchronous
 * reseal, then discard the old key. Callbacks run under the vault key lock.
 * The pending key seals new writes immediately, with the old key kept for
 * reads. If promotion fails, either key remains readable and the same
 * rotation can be retried.
 */
export async function rotateCredentialMasterKey(
	masterKey: Uint8Array,
	validate: (current: CredentialCipher | undefined, next: CredentialCipher) => void,
	reseal: (current: CredentialCipher | undefined, next: CredentialCipher) => void,
): Promise<void> {
	if (TEST_PROCESS) throw new Error("The OS credential vault is off limits to tests");
	const next = new CredentialCipher(masterKey);
	const key = Buffer.from(masterKey).toString("base64");
	return withVaultKeyLock(async () => {
		const keys = await readVaultKeys();
		if (keys?.pending && keys.pending !== key) {
			throw new Error("A credential key rotation is pending; retry it with the same replacement key first");
		}
		const current = keys ? cipherFromKeys(keys) : undefined;
		validate(current, next);
		if (!keys) {
			// Validation proved that all existing sealed rows already use this key.
			await Bun.secrets.set({ ...VAULT_ENTRY, value: key });
		} else if (keys.current !== key && !keys.pending) {
			const staged = { current: keys.current, pending: key };
			// Publish both keys before SQLite writes any row with the replacement.
			await Bun.secrets.set({ ...VAULT_ENTRY, value: JSON.stringify(staged) });
			unlocked = cipherFromKeys(staged);
		} else if (keys.pending) {
			unlocked = current;
		}
		reseal(current, next);
		if (keys && (keys.current !== key || keys.pending)) {
			await Bun.secrets.set({ ...VAULT_ENTRY, value: key });
		}
		unlocked = next;
	});
}

/** The cipher an earlier {@link loadCredentialCipher} found in this process; lets synchronous openers read sealed rows. */
export function unlockedCredentialCipher(): CredentialCipher | undefined {
	return unlocked;
}
