/**
 * Bearer-token file helpers shared by the auth broker and auth gateway CLIs.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";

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

/** Write a token file readable only by the current user. */
export async function writeTokenFile(file: string, token: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await fs.writeFile(file, token, { mode: 0o600 });
	try {
		await fs.chmod(file, 0o600);
	} catch {
		// Best-effort (e.g. Windows).
	}
}

/** Generate a random URL-safe bearer token. */
export function generateToken(): string {
	return crypto.randomBytes(32).toString("base64url");
}

/**
 * The `token [--regenerate] [--json]` verb both CLIs share: print the token at `file` (`ensure` creates it when
 * missing), or write and print a fresh one with `regenerate`; `json` prints `{token, path}`.
 */
export async function printTokenFile(
	file: string,
	ensure: () => Promise<string>,
	options: { regenerate?: boolean; json?: boolean },
): Promise<void> {
	let token: string;
	if (options.regenerate) {
		token = generateToken();
		await writeTokenFile(file, token);
	} else {
		token = await ensure();
	}
	process.stdout.write(options.json ? `${JSON.stringify({ token, path: file })}\n` : `${token}\n`);
}
