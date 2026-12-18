/**
 * Bearer-token file helpers shared by the auth broker and auth gateway CLIs.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { writeFileAtomically } from "../utils/atomic-file";

/** Read a token file; `null` when it is missing or blank. */
export async function readTokenFile(file: string): Promise<string | null> {
	try {
		const raw = await fs.readFile(file, "utf8");
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

/** Generate a random URL-safe bearer token. */
function generateToken(): string {
	return crypto.randomBytes(32).toString("base64url");
}

/**
 * Run `fn` while holding the cross-process lock for the token `file`. The parent folder is created
 * first because the lock lives next to the file.
 */
async function withTokenFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	return withFileLock(file, fn);
}

/**
 * Read the token at `file`, creating it when missing. Creation runs under a cross-process lock, so
 * concurrent first runs agree on one token, and the file is replaced in one step, so a reader
 * without the lock never sees it blank or half-written.
 */
export async function ensureTokenFile(file: string): Promise<string> {
	const existing = await readTokenFile(file);
	if (existing) return existing;

	return withTokenFileLock(file, async () => {
		// Another process may have created the token while this one waited for the lock.
		const winner = await readTokenFile(file);
		if (winner) return winner;
		const token = generateToken();
		await writeFileAtomically(file, token);
		return token;
	});
}

/**
 * The `token [--regenerate] [--json]` verb both CLIs share: print the token at `file` (created when
 * missing), or write and print a fresh one with `regenerate`; `json` prints `{token, path}`.
 */
export async function printTokenFile(file: string, options: { regenerate?: boolean; json?: boolean }): Promise<void> {
	let token: string;
	if (options.regenerate) {
		token = generateToken();
		await withTokenFileLock(file, () => writeFileAtomically(file, token));
	} else {
		token = await ensureTokenFile(file);
	}
	process.stdout.write(options.json ? `${JSON.stringify({ token, path: file })}\n` : `${token}\n`);
}
