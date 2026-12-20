import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	accountId,
	accountsFile,
	accountsRoot,
	agyEnv,
	agyPath,
	globalConfigDir,
	globalStateDir,
	loginStatus,
	runAgy,
	tokenFileNames,
} from "./cli";

export interface AgyAccount {
	id: string;
	email: string;
	home: string;
}

export type AccountFamily = "gemini" | "claude";
export const ompLoginMarker = join(accountsRoot, "omp-login");
const linkedAccountsFile = join(accountsRoot, "linked.json");
const legacyAccountsRoot = join(homedir(), ".omp", "agent", "antigravity-accounts");
const legacyCooldownFile = join(accountsRoot, "cooldowns.json");
const cooldownDir = join(accountsRoot, "cooldowns");
const homeLinks = [".config", ".cache", ".local", ".bun", ".npm", ".gitconfig", "go", ".ssh"];
const sharedDirs = ["brain", "cache", "implicit", "annotations", "media_cas", "persistent_terminals", "builtin"];
const lastFailureAt = new Map<string, number>();
const lastUsed = new Map<string, number>();
let installation: string | undefined;
let legacyCooldownsChecked = false;

function hasPath(path: string) {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function ensureDir(path: string) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	try {
		chmodSync(path, 0o700);
	} catch {}
}

function installationId() {
	if (installation) return installation;
	for (const path of [join(globalStateDir, "installation_id"), join(accountsRoot, "installation_id")]) {
		if (!hasPath(path)) continue;
		const value = readFileSync(path, "utf8").trim();
		if (value) return (installation = value);
	}
	ensureDir(accountsRoot);
	const value = randomUUID();
	writeFileSync(join(accountsRoot, "installation_id"), `${value}\n`, { mode: 0o644 });
	return (installation = value);
}

function ensureAccountHome(home: string) {
	ensureDir(home);
	const ompLink = join(home, ".omp");
	if (hasPath(ompLink) && lstatSync(ompLink).isSymbolicLink()) {
		try {
			unlinkSync(ompLink);
		} catch {}
	}
	for (const name of homeLinks) {
		const source = join(homedir(), name);
		const target = join(home, name);
		if (!hasPath(source) || hasPath(target)) continue;
		try {
			symlinkSync(source, target);
		} catch {}
	}
	const gemini = join(home, ".gemini");
	ensureDir(gemini);
	if (hasPath(globalConfigDir) && !hasPath(join(gemini, "config"))) {
		try {
			symlinkSync(globalConfigDir, join(gemini, "config"));
		} catch {}
	}
	const state = join(gemini, "antigravity-cli");
	ensureDir(state);
	const marker = join(state, "antigravity-oauth-token-unified-session");
	if (!hasPath(marker)) writeFileSync(marker, "", { mode: 0o600 });
	try {
		chmodSync(marker, 0o600);
	} catch {}
	const id = join(state, "installation_id");
	const sharedId = installationId();
	let currentId = "";
	try {
		currentId = readFileSync(id, "utf8");
	} catch {}
	if (currentId !== sharedId) writeFileSync(id, sharedId, { mode: 0o644 });
	const conversations = join(state, "conversations");
	if (hasPath(conversations) && lstatSync(conversations).isSymbolicLink()) {
		try {
			unlinkSync(conversations);
		} catch {}
	}
	if (!hasPath(conversations)) ensureDir(conversations);
	for (const name of sharedDirs) {
		const target = join(state, name);
		if (hasPath(target) && lstatSync(target).isSymbolicLink()) {
			try {
				unlinkSync(target);
			} catch {}
		}
		if (hasPath(target)) continue;
		if (name === "builtin" && hasPath(join(globalStateDir, name))) {
			try {
				cpSync(join(globalStateDir, name), target, { recursive: true });
			} catch {
				ensureDir(target);
			}
		} else {
			ensureDir(target);
		}
	}
	ensureDir(join(state, "log"));
	const bin = join(state, "bin");
	if (!hasPath(bin) && hasPath(join(globalStateDir, "bin"))) {
		try {
			cpSync(join(globalStateDir, "bin"), bin, { recursive: true });
		} catch {}
	}
	const settings = join(globalStateDir, "settings.json");
	const settingsTarget = join(state, "settings.json");
	if (!hasPath(settingsTarget) && hasPath(settings)) copyFileSync(settings, settingsTarget);
}

function copyCredentials(fromState: string, toState: string) {
	for (const name of tokenFileNames) {
		const source = join(fromState, name);
		if (!hasPath(source)) continue;
		const target = join(toState, name);
		copyFileSync(source, target);
		try {
			chmodSync(target, 0o600);
		} catch {}
	}
}

function createPendingHome() {
	ensureDir(accountsRoot);
	const pending = join(accountsRoot, `pending-${randomUUID()}`);
	ensureAccountHome(pending);
	return pending;
}

function claimPendingAccount(pending: string, email: string): AgyAccount {
	const id = accountId(email);
	const home = join(accountsRoot, id);
	const accounts = loadAccounts();
	const existing = accounts.find(account => account.id === id);
	const state = join(pending, ".gemini", "antigravity-cli");
	if (existing) {
		ensureAccountHome(existing.home);
		copyCredentials(state, join(existing.home, ".gemini", "antigravity-cli"));
		if (existing.email !== email) {
			existing.email = email;
			saveAccounts(accounts);
		}
		rmSync(pending, { recursive: true, force: true });
		return existing;
	}
	if (hasPath(home)) {
		ensureAccountHome(home);
		copyCredentials(state, join(home, ".gemini", "antigravity-cli"));
	} else {
		renameSync(pending, home);
	}
	const added = { id, email, home };
	accounts.push(added);
	saveAccounts(accounts);
	return added;
}

function oauthCredentialsFor(account: AgyAccount): OAuthCredentials {
	const path = join(account.home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
	let access = "";
	let refresh = "";
	let expires = NaN;
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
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
	const pending = createPendingHome();
	callbacks.onProgress?.("Sign in with agy. Check your quota in /usage after signing in.");
	const child = Bun.spawn([agyPath, "login", "--no-browser"], {
		cwd: homedir(),
		env: agyEnv(pending, false),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		signal: callbacks.signal,
		timeout: 10 * 60_000,
	});
	const decoder = new TextDecoder();
	let output = "";
	let found = false;
	const auth = Promise.withResolvers<string>();
	const scan = (chunk: Uint8Array, end = false) => {
		output += decoder.decode(chunk, { stream: !end });
		if (found) return;
		const match = end
			? /https:\/\/accounts\.google\.com\/[^\s\x1b]+/.exec(output)
			: /https:\/\/accounts\.google\.com\/[^\s\x1b]+(?=[\s\x1b])/.exec(output);
		if (match) {
			found = true;
			auth.resolve(match[0]);
		}
	};
	const pump = async (stream: ReadableStream<Uint8Array> | undefined) => {
		if (!stream) return;
		for await (const chunk of stream) scan(chunk);
		scan(new Uint8Array(), true);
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
		const account = claimPendingAccount(pending, email);
		const credentials = oauthCredentialsFor(account);
		claimed = true;
		writeFileSync(ompLoginMarker, `${account.id}\n`, { mode: 0o600 });
		return credentials;
	} finally {
		try {
			child.kill("SIGKILL");
		} catch {}
		await Promise.race([child.exited.catch(() => {}), Bun.sleep(250)]);
		if (!claimed) rmSync(pending, { recursive: true, force: true });
	}
}

export const antigravityOAuth = {
	name: "Antigravity (agy)",
	login: loginOAuth,
	async refreshToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
		const accounts = loadAccounts();
		const account =
			accounts.find(item => item.id === credentials.accountId) ??
			(credentials.email ? accounts.find(item => item.email === credentials.email!.toLowerCase()) : undefined);
		if (!account) return credentials;
		try {
			const current = oauthCredentialsFor(account);
			if (current.expires > Date.now() + 60_000) return { ...credentials, ...current };
		} catch {}
		await runAgy(["usage", "--json"], { home: account.home, signal, timeout: 10_000 }).catch(() => undefined);
		try {
			return { ...credentials, ...oauthCredentialsFor(account) };
		} catch {
			return credentials;
		}
	},
	getApiKey(credentials: OAuthCredentials) {
		return credentials.access;
	},
};

export function loadAccounts(): AgyAccount[] {
	try {
		const parsed = JSON.parse(readFileSync(accountsFile, "utf8"));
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
				home: typeof home === "string" && home ? home : join(accountsRoot, id),
			});
		}
		return accounts;
	} catch {
		return [];
	}
}

function saveAccounts(accounts: AgyAccount[]) {
	ensureDir(accountsRoot);
	const temporary = `${accountsFile}.tmp.${process.pid}`;
	writeFileSync(temporary, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
	renameSync(temporary, accountsFile);
}

async function adoptGlobalAccount(): Promise<AgyAccount | undefined> {
	const state = globalStateDir;
	if (!tokenFileNames.some(name => hasPath(join(state, name)))) return undefined;
	let email: string | undefined;
	try {
		email = await loginStatus();
	} catch {
		return undefined;
	}
	if (!email) return undefined;
	const id = accountId(email);
	const home = join(accountsRoot, id);
	ensureAccountHome(home);
	copyCredentials(state, join(home, ".gemini", "antigravity-cli"));
	return { id, email, home };
}

function migrateLegacyAccounts() {
	if (hasPath(accountsFile)) return;
	const oldFile = join(legacyAccountsRoot, "accounts.json");
	if (!hasPath(oldFile)) return;
	ensureDir(accountsRoot);
	copyFileSync(oldFile, accountsFile);
	const accounts = loadAccounts();
	for (const account of accounts) {
		const oldHome = account.home;
		const newHome = join(accountsRoot, account.id);
		if (oldHome !== newHome && hasPath(oldHome)) {
			if (!hasPath(newHome)) renameSync(oldHome, newHome);
			account.home = newHome;
		}
	}
	saveAccounts(accounts);
	for (const name of ["installation_id", "omp-login"]) {
		const old = join(legacyAccountsRoot, name);
		const next = join(accountsRoot, name);
		if (hasPath(old) && !hasPath(next)) renameSync(old, next);
	}
}

export async function ensureAccounts(): Promise<AgyAccount[]> {
	migrateLegacyAccounts();
	ensureDir(accountsRoot);
	const existing = loadAccounts();
	if (existing.length) {
		for (const account of existing) ensureAccountHome(account.home);
		return existing;
	}
	const adopted = await adoptGlobalAccount();
	if (!adopted) return [];
	const accounts = loadAccounts();
	if (!accounts.some(account => account.id === adopted.id)) {
		accounts.push(adopted);
		saveAccounts(accounts);
	}
	return loadAccounts();
}

export function setLinkedAccountIds(ids: string[] | undefined) {
	try {
		if (ids === undefined) {
			try {
				unlinkSync(linkedAccountsFile);
			} catch {}
			return;
		}
		const content = `${JSON.stringify([...new Set(ids)].sort())}\n`;
		try {
			if (readFileSync(linkedAccountsFile, "utf8") === content) return;
		} catch {}
		ensureDir(accountsRoot);
		const temporary = `${linkedAccountsFile}.tmp.${process.pid}`;
		writeFileSync(temporary, content, { mode: 0o600 });
		renameSync(temporary, linkedAccountsFile);
	} catch {}
}

export function linkedAccountIds(): string[] | undefined {
	if (!existsSync(linkedAccountsFile)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(linkedAccountsFile, "utf8"));
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((id): id is string => typeof id === "string" && /^[a-f0-9]{24}$/.test(id));
	} catch {
		return [];
	}
}

export function familyOfModel(model: string): AccountFamily {
	return /^(claude|gpt)/i.test(model) ? "claude" : "gemini";
}

function cooldownPath(id: string, family?: AccountFamily) {
	return join(cooldownDir, `${id}.${family ?? "all"}.json`);
}

function readCooldownFile(path: string) {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	} catch {
		return 0;
	}
}

function writeCooldownFile(path: string, until: number) {
	const now = Date.now();
	if (until <= now) {
		try {
			unlinkSync(path);
		} catch {}
		return;
	}
	try {
		ensureDir(cooldownDir);
		const temporary = `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
		writeFileSync(temporary, JSON.stringify(until), { mode: 0o600 });
		renameSync(temporary, path);
	} catch {}
}

function migrateLegacyCooldowns() {
	if (legacyCooldownsChecked) return;
	legacyCooldownsChecked = true;
	if (!existsSync(legacyCooldownFile)) return;
	try {
		const parsed: unknown = JSON.parse(readFileSync(legacyCooldownFile, "utf8"));
		if (!parsed || typeof parsed !== "object") return;
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value !== "number" || !Number.isFinite(value)) continue;
			const colon = key.lastIndexOf(":");
			if (colon <= 0) continue;
			const id = key.slice(0, colon);
			const rawFamily = key.slice(colon + 1);
			const family: AccountFamily | undefined =
				rawFamily === "gemini" || rawFamily === "claude" ? rawFamily : undefined;
			writeCooldownFile(cooldownPath(id, family), value);
		}
		unlinkSync(legacyCooldownFile);
	} catch {}
}

export function isAccountCooling(id: string, family?: AccountFamily) {
	migrateLegacyCooldowns();
	const all = readCooldownFile(cooldownPath(id));
	if (!family) return all > Date.now();
	return Math.max(all, readCooldownFile(cooldownPath(id, family))) > Date.now();
}

export function markAccountFailure(id: string, durationMs: number, family?: AccountFamily) {
	migrateLegacyCooldowns();
	const now = Date.now();
	lastFailureAt.set(id, now);
	const path = cooldownPath(id, family);
	writeCooldownFile(path, Math.max(readCooldownFile(path), now + durationMs));
}

export function clearAccountFailure(id: string, family?: AccountFamily) {
	migrateLegacyCooldowns();
	try {
		if (family) {
			for (const target of [cooldownPath(id), cooldownPath(id, family)]) {
				try {
					unlinkSync(target);
				} catch {}
			}
		} else {
			for (const name of readdirSync(cooldownDir)) {
				if (name.startsWith(`${id}.`)) {
					try {
						unlinkSync(join(cooldownDir, name));
					} catch {}
				}
			}
		}
	} catch {}
	lastFailureAt.delete(id);
}

export function markAccountUsed(id: string) {
	lastUsed.set(id, Date.now());
}

export function lastUsedAt(id: string) {
	return lastUsed.get(id) ?? 0;
}

export function nextAccountReadyAt(accounts: AgyAccount[], family?: AccountFamily) {
	migrateLegacyCooldowns();
	const now = Date.now();
	const ready = accounts
		.map(account =>
			Math.max(
				readCooldownFile(cooldownPath(account.id)),
				family ? readCooldownFile(cooldownPath(account.id, family)) : 0,
			),
		)
		.filter(until => until > now);
	return ready.length ? Math.min(...ready) : undefined;
}

export async function accountsForRequest(
	preference?: string,
	allowed?: readonly string[],
	family?: AccountFamily,
): Promise<AgyAccount[]> {
	migrateLegacyCooldowns();
	const accounts = await ensureAccounts();
	const scoped = allowed === undefined ? accounts : accounts.filter(account => allowed.includes(account.id));
	const chosen = preference && preference !== "auto" ? scoped.find(account => account.id === preference) : undefined;
	return scoped
		.filter(account => !isAccountCooling(account.id, family))
		.sort((a, b) => {
			const priorityA = a.id === chosen?.id ? -1 : 0;
			const priorityB = b.id === chosen?.id ? -1 : 0;
			if (priorityA !== priorityB) return priorityA - priorityB;
			return (lastFailureAt.get(a.id) ?? 0) - (lastFailureAt.get(b.id) ?? 0);
		});
}
