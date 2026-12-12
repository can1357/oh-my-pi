import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Owned temporary directory, removed via `remove()` or `using`/`await using`.
 *
 * Relative prefixes create under the OS temp dir, never the process cwd; an
 * absolute prefix picks the parent, e.g. `path.join(os.homedir(), ".omp-x-")`.
 * No prefix means `"pi-temp-"`.
 */
export class TempDir {
	#path: string;
	private constructor(path: string) {
		this.#path = path;
	}

	static createSync(prefix?: string): TempDir {
		return new TempDir(fs.mkdtempSync(normalizePrefix(prefix)));
	}

	static async create(prefix?: string): Promise<TempDir> {
		return new TempDir(await fsPromises.mkdtemp(normalizePrefix(prefix)));
	}

	#removePromise: Promise<void> | null = null;

	path(): string {
		return this.#path;
	}

	absolute(): string {
		return path.resolve(this.#path);
	}

	remove(): Promise<void> {
		if (this.#removePromise) {
			return this.#removePromise;
		}
		const removePromise = removeWithRetries(this.#path);
		this.#removePromise = removePromise;
		return removePromise;
	}

	removeSync(): void {
		removeSyncWithRetries(this.#path);
		this.#removePromise = Promise.resolve();
	}

	toString(): string {
		return this.#path;
	}

	join(...paths: string[]): string {
		return path.join(this.#path, ...paths);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await this.remove();
		} catch {
			// Ignore cleanup errors
		}
	}

	[Symbol.dispose](): void {
		try {
			this.removeSync();
		} catch {
			// Ignore cleanup errors
		}
	}
}

let tempDir: string | undefined;

function normalizePrefix(prefix = "pi-temp-"): string {
	return path.isAbsolute(prefix) ? prefix : path.join((tempDir ??= os.tmpdir()), prefix);
}

const kRemoveOptions = { recursive: true, force: true } as const;
const kRemoveRetries = 40;
// 50ms × 40 retries = 2s total retry window. Windows holds file locks on
// SQLite DBs for up to ~1.5s after close(); the previous 25ms (1s total)
// was too short for some test cleanup scenarios.
const kRemoveRetryDelayMs = 50;
const kRetryableRemoveErrorCodes = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/** Removes a path recursively, retrying transient Windows deletion failures. */
export async function removeWithRetries(target: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await fsPromises.rm(target, kRemoveOptions);
			return;
		} catch (err) {
			if (!shouldRetryRemove(err, attempt)) throw err;
			// bun on Windows finalizes SQLite's db/-wal/-shm file and directory
			// handles on GC, so a closed database can still block deletion for
			// seconds. One forced major collection on the first retry releases
			// them immediately instead of burning the retry window.
			if (attempt === 0) Bun.gc(true);
			await Bun.sleep(kRemoveRetryDelayMs);
		}
	}
}

export function removeSyncWithRetries(target: string): void {
	for (let attempt = 0; ; attempt++) {
		try {
			fs.rmSync(target, kRemoveOptions);
			return;
		} catch (err) {
			if (!shouldRetryRemove(err, attempt)) throw err;
			if (attempt === 0) Bun.gc(true);
			Bun.sleepSync(kRemoveRetryDelayMs);
		}
	}
}

function shouldRetryRemove(err: unknown, attempt: number): boolean {
	return attempt < kRemoveRetries && process.platform === "win32" && isRetryableRemoveError(err);
}

function isRetryableRemoveError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		typeof err.code === "string" &&
		kRetryableRemoveErrorCodes.has(err.code)
	);
}

// A just-written directory can stay locked on Windows for a few seconds while an
// antivirus scanner (such as Microsoft Defender) or the search indexer reads its
// new files. Renaming the directory then fails with EPERM, EACCES, or EBUSY.
// The delays back off to an 8.5 s total window; a fresh `git clone` of a small
// repository was measured locked for about 2 s.
const kRenameRetryDelaysMs = [100, 200, 400, 800, 1000, 1000, 1000, 1000, 1000, 1000, 1000] as const;
const kRetryableRenameErrorCodes = new Set(["EACCES", "EBUSY", "EPERM"]);

/** Renames a path, retrying the transient lock failures of Windows with a bounded backoff. */
export async function renameWithRetries(from: string, to: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await fsPromises.rename(from, to);
			return;
		} catch (err) {
			const delay = kRenameRetryDelaysMs[attempt];
			if (delay === undefined || process.platform !== "win32" || !isRetryableRenameError(err)) throw err;
			await Bun.sleep(delay);
		}
	}
}

function isRetryableRenameError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		typeof err.code === "string" &&
		kRetryableRenameErrorCodes.has(err.code)
	);
}
