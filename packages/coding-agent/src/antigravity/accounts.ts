import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage, OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { isEexist, isEnoent, isRecord, pathExists, withFileLock } from "@oh-my-pi/pi-utils";
import {
	accountId,
	accountsFile,
	accountsRoot,
	agyEnv,
	agyPath,
	globalConfigDir,
	globalStateDir,
	loginStatus,
	provider,
	runAgy,
	tokenFileNames,
} from "./cli";

export interface AgyAccount {
	id: string;
	email: string;
	home: string;
}

export type AccountFamily = "gemini" | "claude";
export const ompLoginMarker = path.join(accountsRoot, "omp-login");
const legacyAccountsRoot = path.join(os.homedir(), ".omp", "agent", "antigravity-accounts");
const legacyCooldownFile = path.join(accountsRoot, "cooldowns.json");
const cooldownDir = path.join(accountsRoot, "cooldowns");
const homeLinks = [".config", ".cache", ".local", ".bun", ".npm", ".gitconfig", "go", ".ssh"];
const sharedDirs = ["brain", "cache", "implicit", "annotations", "media_cas", "persistent_terminals", "builtin"];
const lastFailureAt = new Map<string, number>();
const lastUsed = new Map<string, number>();
let installation: string | undefined;

async function ensureDir(dir: string) {
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700);
}

async function installationId() {
	if (installation) return installation;
	for (const dir of [globalStateDir, accountsRoot]) {
		try {
			const value = (await Bun.file(path.join(dir, "installation_id")).text()).trim();
			if (value) return (installation = value);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	const id = crypto.randomUUID();
	await Bun.write(path.join(accountsRoot, "installation_id"), `${id}\n`);
	return (installation = id);
}

async function removeLegacyLink(file: string) {
	try {
		if ((await fs.lstat(file)).isSymbolicLink()) await fs.unlink(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

async function ensureAccountHome(home: string) {
	await ensureDir(home);
	await removeLegacyLink(path.join(home, ".omp"));
	for (const name of homeLinks) {
		const source = path.join(os.homedir(), name);
		const target = path.join(home, name);
		if (!(await pathExists(source)) || (await pathExists(target))) continue;
		try {
			await fs.symlink(source, target);
		} catch (error) {
			if (!isEexist(error) && process.platform !== "win32") throw error;
		}
	}
	const gemini = path.join(home, ".gemini");
	const state = path.join(gemini, "antigravity-cli");
	await ensureDir(gemini);
	await ensureDir(state);
	const config = path.join(gemini, "config");
	await removeLegacyLink(config);
	if (!(await pathExists(config))) {
		if (await pathExists(globalConfigDir)) await fs.cp(globalConfigDir, config, { recursive: true });
		else await ensureDir(config);
	}
	const marker = path.join(state, "antigravity-oauth-token-unified-session");
	if (!(await pathExists(marker))) await Bun.write(marker, "", { mode: 0o600 });
	await fs.chmod(marker, 0o600);
	const id = path.join(state, "installation_id");
	const sharedId = await installationId();
	try {
		if ((await Bun.file(id).text()).trim() !== sharedId) await Bun.write(id, sharedId);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		await Bun.write(id, sharedId);
	}
	for (const name of ["conversations", ...sharedDirs, "log", "bin"]) {
		const target = path.join(state, name);
		await removeLegacyLink(target);
		if (await pathExists(target)) continue;
		const source = path.join(globalStateDir, name);
		if ((name === "builtin" || name === "bin") && (await pathExists(source))) {
			await fs.cp(source, target, { recursive: true });
		} else if (name !== "bin") {
			await ensureDir(target);
		}
	}
	const settings = path.join(globalStateDir, "settings.json");
	const target = path.join(state, "settings.json");
	if (!(await pathExists(target)) && (await pathExists(settings))) await fs.copyFile(settings, target);
}

async function copyCredentials(fromState: string, toState: string) {
	for (const name of tokenFileNames) {
		const target = path.join(toState, name);
		try {
			await fs.copyFile(path.join(fromState, name), target);
			await fs.chmod(target, 0o600);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
}

async function createPendingHome() {
	await ensureDir(accountsRoot);
	const pending = path.join(accountsRoot, `pending-${crypto.randomUUID()}`);
	await withFileLock(accountsFile, () => ensureAccountHome(pending));
	return pending;
}

async function claimPendingAccount(pending: string, email: string): Promise<AgyAccount> {
	return withFileLock(accountsFile, async () => {
		const id = accountId(email);
		const accounts = await loadAccounts();
		const existing = accounts.find(account => account.id === id);
		const home = existing?.home ?? path.join(accountsRoot, id);
		if (existing || (await pathExists(home))) {
			await ensureAccountHome(home);
			await copyCredentials(
				path.join(pending, ".gemini", "antigravity-cli"),
				path.join(home, ".gemini", "antigravity-cli"),
			);
			await fs.rm(pending, { recursive: true, force: true });
		} else {
			await fs.rename(pending, home);
		}
		const added = { id, email, home };
		if (existing) existing.email = email;
		else accounts.push(added);
		await saveAccounts(accounts);
		return added;
	});
}

async function oauthCredentialsFor(account: AgyAccount): Promise<OAuthCredentials> {
	const file = path.join(account.home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
	let access = "";
	let refresh = "";
	let expires = NaN;
	try {
		const raw: unknown = await Bun.file(file).json();
		if (raw && typeof raw === "object" && "token" in raw && raw.token && typeof raw.token === "object") {
			const token = raw.token;
			if ("access_token" in token && typeof token.access_token === "string") access = token.access_token;
			if ("refresh_token" in token && typeof token.refresh_token === "string") refresh = token.refresh_token;
			if ("expiry" in token && typeof token.expiry === "string") expires = Date.parse(token.expiry);
		}
	} catch {}
	if (!access || !refresh) throw new Error("Antigravity returned incomplete credentials.");
	return {
		access,
		refresh,
		expires: Number.isFinite(expires) ? expires : Date.now() + 60_000,
		email: account.email,
		accountId: account.id,
	};
}

async function loginOAuth(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	if (callbacks.signal?.aborted) throw new Error("Antigravity sign-in cancelled.");
	const pending = await createPendingHome();
	callbacks.onProgress?.("Sign in with agy. Check your quota in /usage after signing in.");
	const child = Bun.spawn([agyPath, "login", "--no-browser"], {
		cwd: os.homedir(),
		env: agyEnv(pending, false),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		signal: callbacks.signal,
		timeout: 10 * 60_000,
	});
	let found = false;
	const auth = Promise.withResolvers<string>();
	const scan = (text: string, end: boolean) => {
		if (found) return;
		const match = end
			? /https:\/\/accounts\.google\.com\/[^\s\x1b]+/.exec(text)
			: /https:\/\/accounts\.google\.com\/[^\s\x1b]+(?=[\s\x1b])/.exec(text);
		if (match) {
			found = true;
			auth.resolve(match[0]);
		}
	};
	const pump = async (stream: ReadableStream<Uint8Array> | undefined) => {
		if (!stream) return;
		const decoder = new TextDecoder();
		let text = "";
		for await (const chunk of stream) {
			text += decoder.decode(chunk, { stream: true });
			scan(text, false);
			if (text.length > 16_384) text = text.slice(-8_192);
		}
		text += decoder.decode();
		scan(text, true);
	};
	const pumps = Promise.all([
		pump(child.stdout as ReadableStream<Uint8Array>),
		pump(child.stderr as ReadableStream<Uint8Array>),
	]);
	void pumps.then(
		() => {
			if (!found) {
				found = true;
				auth.reject(new Error("Antigravity CLI did not return a sign-in URL."));
			}
		},
		error => {
			if (!found) {
				found = true;
				auth.reject(error instanceof Error ? error : new Error(String(error)));
			}
		},
	);
	let claimed = false;
	try {
		const url = await auth.promise;
		callbacks.onAuth({
			url,
			instructions: "Sign in with Google, then paste the authorization code or callback URL.",
		});
		const input = callbacks.onManualCodeInput
			? await callbacks.onManualCodeInput(callbacks.signal)
			: await callbacks.onPrompt({ message: "Authorization code or callback URL", secret: true });
		let code = input.trim();
		if (/^https?:\/\//i.test(code)) {
			try {
				code = new URL(code).searchParams.get("code") ?? "";
			} catch {
				code = "";
			}
		}
		if (!code || /[\r\n]/.test(code)) throw new Error("Invalid Antigravity authorization code.");
		if (callbacks.signal?.aborted) throw new Error("Antigravity sign-in cancelled.");
		child.stdin.write(`${code}\n`);
		await child.stdin.end();
		const exitCode = await child.exited;
		await pumps.catch(() => {});
		if (callbacks.signal?.aborted) throw new Error("Antigravity sign-in cancelled.");
		if (exitCode !== 0) throw new Error("agy sign-in failed. Try again.");
		const email = await loginStatus(pending, callbacks.signal);
		if (!email) throw new Error("Could not identify the signed-in Antigravity account.");
		const account = await claimPendingAccount(pending, email);
		const credentials = await oauthCredentialsFor(account);
		claimed = true;
		await Bun.write(ompLoginMarker, `${account.id}\n`, { mode: 0o600 });
		return credentials;
	} finally {
		try {
			child.kill("SIGKILL");
		} catch {}
		await Promise.race([child.exited.catch(() => {}), Bun.sleep(250)]);
		if (!claimed) await fs.rm(pending, { recursive: true, force: true });
	}
}

export const antigravityOAuth = {
	name: "Antigravity (agy)",
	login: loginOAuth,
	async refreshToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
		const accounts = await loadAccounts();
		const account =
			accounts.find(item => item.id === credentials.accountId) ??
			(credentials.email ? accounts.find(item => item.email === credentials.email!.toLowerCase()) : undefined);
		if (!account) return credentials;
		try {
			const current = await oauthCredentialsFor(account);
			if (current.expires > Date.now() + 60_000) return { ...credentials, ...current };
		} catch {}
		await runAgy(["usage", "--json"], { home: account.home, signal, timeout: 10_000 }).catch(() => undefined);
		try {
			return { ...credentials, ...(await oauthCredentialsFor(account)) };
		} catch {
			return credentials;
		}
	},
	getApiKey(credentials: OAuthCredentials) {
		return credentials.access;
	},
};

export async function loadAccounts(): Promise<AgyAccount[]> {
	try {
		const parsed: unknown = await Bun.file(accountsFile).json();
		if (!Array.isArray(parsed)) return [];
		const seen = new Set<string>();
		const accounts: AgyAccount[] = [];
		for (const raw of parsed) {
			if (!isRecord(raw)) continue;
			const { id, email, home } = raw;
			if (typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id) || typeof email !== "string" || !email.includes("@"))
				continue;
			if (seen.has(id)) continue;
			seen.add(id);
			accounts.push({
				id,
				email: email.toLowerCase(),
				home: typeof home === "string" && home ? home : path.join(accountsRoot, id),
			});
		}
		return accounts;
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

async function saveAccounts(accounts: AgyAccount[]) {
	const temporary = `${accountsFile}.tmp.${crypto.randomUUID()}`;
	await Bun.write(temporary, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(temporary, accountsFile);
}

async function adoptGlobalAccount(): Promise<AgyAccount | undefined> {
	const tokens = await Promise.all(tokenFileNames.map(name => pathExists(path.join(globalStateDir, name))));
	if (!tokens.some(Boolean)) return undefined;
	const email = await loginStatus().catch(() => undefined);
	if (!email) return undefined;
	const id = accountId(email);
	const home = path.join(accountsRoot, id);
	await ensureAccountHome(home);
	await copyCredentials(globalStateDir, path.join(home, ".gemini", "antigravity-cli"));
	if ((await loginStatus(home).catch(() => undefined)) !== email) return undefined;
	return { id, email, home };
}

async function migrateLegacyAccounts() {
	if (await pathExists(accountsFile)) return;
	const oldFile = path.join(legacyAccountsRoot, "accounts.json");
	if (!(await pathExists(oldFile))) return;
	await fs.copyFile(oldFile, accountsFile);
	const accounts = await loadAccounts();
	for (const account of accounts) {
		const oldHome = account.home;
		const newHome = path.join(accountsRoot, account.id);
		if (oldHome !== newHome && (await pathExists(oldHome))) {
			if (!(await pathExists(newHome))) await fs.rename(oldHome, newHome);
			account.home = newHome;
		}
	}
	await saveAccounts(accounts);
	for (const name of ["installation_id", "omp-login"]) {
		const old = path.join(legacyAccountsRoot, name);
		const next = path.join(accountsRoot, name);
		if ((await pathExists(old)) && !(await pathExists(next))) await fs.rename(old, next);
	}
}

let legacyImport: Promise<number> | undefined;

/** Import legacy OMP credentials without a browser flow or changing the legacy provider. */
export function importLegacyAccounts(authStorage: AuthStorage): Promise<number> {
	legacyImport ??= (async () => {
		const legacy = authStorage.credentials.list("antigravity-cli").flatMap(entry => {
			if (entry.credential.type !== "oauth" || !entry.credential.email) return [];
			const { access, refresh, expires, email } = entry.credential;
			return access && refresh ? [{ access, refresh, expires, email: email.toLowerCase() }] : [];
		});
		if (!legacy.length) return 0;
		await ensureDir(accountsRoot);
		return withFileLock(accountsFile, async () => {
			const accounts = await loadAccounts();
			let added = 0;
			for (const credential of legacy) {
				const id = accountId(credential.email);
				const existing = accounts.find(account => account.id === id);
				const home = existing?.home ?? path.join(accountsRoot, id);
				await ensureAccountHome(home);
				const tokenFile = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
				if (!(await pathExists(tokenFile))) {
					const expiry = Number.isFinite(credential.expires)
						? new Date(credential.expires).toISOString()
						: new Date(0).toISOString();
					await Bun.write(
						tokenFile,
						JSON.stringify({
							token: {
								access_token: credential.access,
								token_type: "Bearer",
								refresh_token: credential.refresh,
								expiry,
							},
							auth_method: "consumer",
							unified: true,
							id_token_email: credential.email,
						}),
						{ mode: 0o600 },
					);
					await fs.chmod(tokenFile, 0o600);
				}
				if (!existing) {
					accounts.push({ id, email: credential.email, home });
					added++;
				}
			}
			if (added) await saveAccounts(accounts);
			return added;
		});
	})().catch(error => {
		legacyImport = undefined;
		throw error;
	});
	return legacyImport;
}

export async function ensureAccounts(): Promise<AgyAccount[]> {
	await ensureDir(accountsRoot);
	return withFileLock(accountsFile, async () => {
		await migrateLegacyAccounts();
		const accounts = await loadAccounts();
		if (accounts.length) {
			for (const account of accounts) await ensureAccountHome(account.home);
			return accounts;
		}
		const adopted = await adoptGlobalAccount();
		if (!adopted) return [];
		await saveAccounts([adopted]);
		return [adopted];
	});
}

export function familyOfModel(model: string): AccountFamily {
	const modelClass = classifyModel(provider, model, { lenient: true }).class;
	return modelClass === "anthropic" || modelClass === "openai" || modelClass === "gpt-oss" ? "claude" : "gemini";
}

function cooldownPath(id: string, family?: AccountFamily) {
	return path.join(cooldownDir, `${id}.${family ?? "all"}.json`);
}

async function readCooldownFile(file: string) {
	try {
		const value: unknown = await Bun.file(file).json();
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	} catch (error) {
		if (isEnoent(error) || error instanceof SyntaxError) return 0;
		throw error;
	}
}

async function extendCooldown(file: string, until: number) {
	if (until <= Date.now()) return;
	await ensureDir(cooldownDir);
	await withFileLock(file, async () => {
		if ((await readCooldownFile(file)) >= until) return;
		const temporary = `${file}.tmp.${crypto.randomUUID()}`;
		await Bun.write(temporary, JSON.stringify(until), { mode: 0o600 });
		await fs.rename(temporary, file);
	});
}

async function migrateLegacyCooldowns() {
	let parsed: unknown;
	try {
		parsed = await Bun.file(legacyCooldownFile).json();
	} catch (error) {
		if (isEnoent(error) || error instanceof SyntaxError) return;
		throw error;
	}
	if (!isRecord(parsed)) return;
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "number" || !Number.isFinite(value)) continue;
		const colon = key.lastIndexOf(":");
		if (colon <= 0) continue;
		const id = key.slice(0, colon);
		if (!/^[a-f0-9]{24}$/.test(id)) continue;
		const rawFamily = key.slice(colon + 1);
		const family = rawFamily === "gemini" || rawFamily === "claude" ? rawFamily : undefined;
		await extendCooldown(cooldownPath(id, family), value);
	}
	await fs.rm(legacyCooldownFile, { force: true });
}

async function cooldownUntil(id: string, family?: AccountFamily) {
	const all = await readCooldownFile(cooldownPath(id));
	return family ? Math.max(all, await readCooldownFile(cooldownPath(id, family))) : all;
}

export async function isAccountCooling(id: string, family?: AccountFamily) {
	return (await cooldownUntil(id, family)) > Date.now();
}

export async function markAccountFailure(id: string, durationMs: number, family?: AccountFamily) {
	const now = Date.now();
	lastFailureAt.set(id, now);
	await extendCooldown(cooldownPath(id, family), now + durationMs);
}

export async function clearAccountFailure(id: string, family: AccountFamily) {
	const failure = lastFailureAt.get(id);
	for (const file of [cooldownPath(id), cooldownPath(id, family)]) {
		const until = await readCooldownFile(file);
		if (!until || until > Date.now()) continue;
		await withFileLock(file, async () => {
			if ((await readCooldownFile(file)) <= Date.now()) await fs.rm(file, { force: true });
		});
	}
	if (failure !== undefined && !(await isAccountCooling(id, family)) && lastFailureAt.get(id) === failure)
		lastFailureAt.delete(id);
}

export function markAccountUsed(id: string) {
	lastUsed.set(id, Date.now());
}

export function lastUsedAt(id: string) {
	return lastUsed.get(id) ?? 0;
}

export async function nextAccountReadyAt(accounts: AgyAccount[], family?: AccountFamily) {
	const ready = (await Promise.all(accounts.map(account => cooldownUntil(account.id, family)))).filter(
		until => until > Date.now(),
	);
	return ready.length ? Math.min(...ready) : undefined;
}

export async function accountsForRequest(
	preference?: string,
	allowed?: readonly string[],
	family?: AccountFamily,
): Promise<AgyAccount[]> {
	await migrateLegacyCooldowns();
	const accounts = await ensureAccounts();
	const scoped: AgyAccount[] = [];
	for (const account of accounts) {
		if (allowed && !allowed.includes(account.id)) continue;
		if (!(await isAccountCooling(account.id, family))) scoped.push(account);
	}
	const chosen = preference && preference !== "auto" ? scoped.find(account => account.id === preference) : undefined;
	return scoped.sort((a, b) => {
		const priorityA = a.id === chosen?.id ? -1 : 0;
		const priorityB = b.id === chosen?.id ? -1 : 0;
		if (priorityA !== priorityB) return priorityA - priorityB;
		return (lastFailureAt.get(a.id) ?? 0) - (lastFailureAt.get(b.id) ?? 0);
	});
}
