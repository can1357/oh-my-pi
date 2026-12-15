/**
 * Bearer-token file helpers shared by the auth broker and auth gateway CLIs.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist, isEnoent } from "@oh-my-pi/pi-utils";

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

/** Write `token` to a new temp file next to `file`, readable only by the current user; returns its path. */
async function writeTempToken(file: string, token: string): Promise<string> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.${crypto.randomUUID()}`;
	await fs.writeFile(temp, token, { mode: 0o600, flag: "wx" });
	return temp;
}

/** Replace the token file in one step, so a concurrent reader never sees it blank or half-written. */
async function writeTokenFile(file: string, token: string): Promise<void> {
	const temp = await writeTempToken(file, token);
	try {
		await fs.rename(temp, file);
	} finally {
		await fs.rm(temp, { force: true });
	}
}

/** Generate a random URL-safe bearer token. */
function generateToken(): string {
	return crypto.randomBytes(32).toString("base64url");
}

/**
 * Read the token at `file`, creating it when missing. The token is written to a private temp file
 * and published with a hard link, which fails when the file exists, so concurrent first runs agree
 * on one token and never read a half-written file.
 */
export async function ensureTokenFile(file: string): Promise<string> {
	const existing = await readTokenFile(file);
	if (existing) return existing;

	const token = generateToken();
	const temp = await writeTempToken(file, token);
	try {
		try {
			await fs.link(temp, file);
			return token;
		} catch (err) {
			if (!isEexist(err)) throw err;
		}
		// Another process published its token first: use that one.
		const winner = await readTokenFile(file);
		if (winner) return winner;
		// The existing file is blank: replace it, then return what is on disk in case another process replaced it too.
		await fs.rename(temp, file);
		return (await readTokenFile(file)) ?? token;
	} finally {
		await fs.rm(temp, { force: true });
	}
}

/**
 * The `token [--regenerate] [--json]` verb both CLIs share: print the token at `file` (created when
 * missing), or write and print a fresh one with `regenerate`; `json` prints `{token, path}`.
 */
export async function printTokenFile(file: string, options: { regenerate?: boolean; json?: boolean }): Promise<void> {
	let token: string;
	if (options.regenerate) {
		token = generateToken();
		await writeTokenFile(file, token);
	} else {
		token = await ensureTokenFile(file);
	}
	process.stdout.write(options.json ? `${JSON.stringify({ token, path: file })}\n` : `${token}\n`);
}
