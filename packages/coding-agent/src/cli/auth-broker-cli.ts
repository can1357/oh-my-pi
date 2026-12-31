/**
 * `omp auth-broker` command handlers.
 *
 * Sub-verbs:
 *   - `serve [--bind=…] [--trust-proxy-headers]` — boots the broker against the local SQLite store.
 *   - `token` / `token --regenerate` — manages the bearer token file.
 *   - `login <provider> [--via=user@host]` — logs into a provider locally, or
 *     via SSH tunnel into a remote broker host.
 *   - `import <file|dir>` — imports CLIProxyAPI-style JSON credentials into
 *     the local SQLite store (typical use: `import ~/.cliproxy/auth`).
 *   - `migrate --from-local [--include-env] [--include-oauth] [--dry-run]` —
 *     uploads local SQLite + env API keys to the broker, skipping anything
 *     the broker already has. A migrated OAuth login is retired locally.
 *   - `status` — health-pings the configured remote broker.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
	type AuthCredential,
	type AuthCredentialSnapshotEntry,
	AuthStorage,
	getEnvApiKey,
	getOAuthProviders,
	isLoginListed,
	isSameOAuthAccount,
	listProvidersWithEnvKey,
	matchesReplacementCredential,
	type OAuthCredential,
	type OAuthRefreshReason,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import { OAUTH_REFRESH_STALLED_OWNER_MS } from "@oh-my-pi/pi-ai/auth/refresh";
import { serializeCredential } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import {
	AuthBrokerClient,
	type CredentialAdoptRequest,
	type CredentialAdoptResponse,
	DEFAULT_AUTH_BROKER_BIND,
	isBrokerNoRouteBody,
	openLocalAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { AuthBrokerError, isDefinitiveOAuthFailure } from "@oh-my-pi/pi-ai/error";
import { refreshProviderOAuthToken, registerOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { BROKER_CALLBACK_PORT_ENV, resolveCallbackPort } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { authPolicyFor, providerDeviceBound } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	$which,
	APP_NAME,
	getAgentDbPath,
	getConfigRootDir,
	getProjectDir,
	logger,
	postmortem,
	VERSION,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { setTransports as setLoggerTransports } from "@oh-my-pi/pi-utils/logger";
import { $ } from "bun";
import { cfgAuthBrokerExtensions } from "../config/model-settings";
import { usableProviderRegistrations } from "../config/provider-trial";
import { isCommandConfigValue } from "../config/resolve-config-value";
import type { Settings } from "../config/settings";
import { loadSessionExtensions } from "../extensibility/extensions/session-discovery";
import { refreshManagedMcpOAuthCredential } from "../mcp/oauth-credentials";
import { isManagedMCPOAuthCredentialId, mcpOAuthServerUrlFromCredentialId } from "../mcp/oauth-flow";
import {
	applyUnpausedProviders,
	resolveAuthBrokerConfig,
	resolveEffectiveSettings,
} from "../session/auth-broker-config";
import { EventBus } from "../utils/event-bus";
import { type AuthServiceExtensionFlags, authServiceExtensionDiscovery } from "./auth-service-extensions";
import { pickIndex, pickOAuthProvider, runTerminalOAuthLogin } from "./oauth-terminal";
import { untilShutdownSignal } from "./shutdown-signal";
import { ensureTokenFile, printTokenFile } from "./token-file";

export type AuthBrokerAction = "serve" | "token" | "login" | "logout" | "status" | "import" | "migrate" | "list";

export interface AuthBrokerCommandArgs {
	action: AuthBrokerAction;
	/** `serve`, `login` and `list` also take the extension flags. */
	flags: AuthServiceExtensionFlags & {
		json?: boolean;
		bind?: string;
		trustProxyHeaders?: boolean;
		regenerate?: boolean;
		via?: string;
		provider?: string;
		dryRun?: boolean;
		/** `login`/`logout`: provider id. `import`: filesystem path. */
		source?: string;
		/** `import`: keep credentials whose JSON had `disabled: true`. */
		includeDisabled?: boolean;
		/** `migrate`: also upload local OAuth (default: api_key only, since OAuth is via cliproxy import). */
		includeOauth?: boolean;
		/** `migrate`: also capture env-var API keys for providers not yet on broker. */
		includeEnv?: boolean;
		/** `migrate`: required `--from-local` source. Reserved for future sources. */
		fromLocal?: boolean;
	};
}

const ACTIONS: readonly AuthBrokerAction[] = [
	"serve",
	"token",
	"login",
	"logout",
	"import",
	"migrate",
	"status",
	"list",
];

function getTokenFilePath(): string {
	return path.join(getConfigRootDir(), "auth-broker.token");
}

/**
 * OAuth refresh handler for `omp auth-broker serve`'s {@link AuthStorage}.
 *
 * The vault holds provider OAuth rows AND OMP-managed `mcp_oauth:*` rows.
 * Provider rows refresh through the login that owns them: an extension's
 * OAuth provider ({@link loadBrokerExtensionProviders}), else the built-in
 * one. MCP rows are
 * self-describing — the embedded token endpoint and client credentials are the
 * only refresh material — so they refresh with a generic `refresh_token` grant.
 * The serve process never loads the MCP manager, so this is the only place that
 * teaches the broker to refresh MCP tokens; without it
 * `POST /v1/credential/:id/refresh` fails with "Unknown OAuth provider" and the
 * background refresher lets MCP access tokens expire (issue #8933).
 */
export function refreshBrokerOAuthCredential(
	provider: string,
	credential: OAuthCredential,
	signal?: AbortSignal,
	reason?: OAuthRefreshReason,
): Promise<OAuthCredentials> {
	if (isManagedMCPOAuthCredentialId(provider)) {
		return refreshManagedMcpOAuthCredential(credential, {
			serverUrl: mcpOAuthServerUrlFromCredentialId(provider),
			signal,
		});
	}
	return refreshProviderOAuthToken(provider, credential, signal, reason);
}

/** The `omp auth-broker serve` vault: tokens refresh in this process through {@link refreshBrokerOAuthCredential}. */
export function createBrokerAuthStorage(store: SqliteAuthCredentialStore): AuthStorage {
	return new AuthStorage(store, {
		refreshOAuthCredential: (provider, _credentialId, credential, signal, reason) =>
			refreshBrokerOAuthCredential(provider, credential, signal, reason),
		refreshOAuthCredentialMints: true,
	});
}

/**
 * Registers the OAuth logins of installed extensions' providers (plugins, `extensions/` directories, `--extension`
 * files) as a session registers them, and given the vault `storage` their usage hooks, so this process can list, log in
 * to and refresh those logins and report their usage. Without them the broker fails every refresh of an extension
 * provider's login ("Unknown OAuth provider"), and its clients lose the provider once the access tokens expire.
 * No model registry: one on the vault would discover catalogs and write the model cache as its credentials change.
 * A broken provider is skipped with a warning and leaves the login and usage hook that were there. A usage key given as a
 * `!command` is neither run nor sent: the broker runs no command for a key.
 */
export async function loadBrokerExtensionProviders(
	settings: Settings,
	flags: AuthServiceExtensionFlags,
	storage?: AuthStorage,
): Promise<void> {
	const allowDiscovery = cfgAuthBrokerExtensions.get(settings);
	if ((!allowDiscovery || flags.noExtensions) && !flags.extensions?.length) return;
	const { runtime } = await loadSessionExtensions(
		authServiceExtensionDiscovery(flags, allowDiscovery),
		getProjectDir(),
		settings,
		new EventBus(),
	);
	const sources = new Map<string, string>();
	for (const { name, config, sourceId } of await usableProviderRegistrations(
		runtime.pendingProviderRegistrations,
		settings,
	)) {
		const previous = sources.get(name);
		sources.set(name, sourceId);
		if (previous !== undefined && previous !== sourceId) {
			storage?.usage.removeProvider(name);
		}
		if (config.oauth) registerOAuthProvider({ ...config.oauth, id: name, sourceId });
		if (!config.usage || !storage) continue;
		const isCommand = isCommandConfigValue(config.apiKey);
		if (isCommand) {
			logger.warn(
				"auth-broker does not run a command for a usage key; using stored accounts or the environment key",
				{
					provider: name,
					path: sourceId,
				},
			);
		}
		storage.usage.setProvider(name, config.usage, isCommand ? undefined : config.apiKey);
	}
}

async function runServe(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	// The broker is a long-running headless service: route structured logs to
	// stdout so a process supervisor (pm2, journald, k8s) captures them, and
	// skip the rotating ~/.omp/logs/ file the TUI default would have used.
	setLoggerTransports({ console: true, file: false });
	// SIGTERM/SIGINT are a supervisor's stop or restart, not a failure: exit 0 once
	// the cleanup pass (which saves an in-flight token refresh) finishes.
	postmortem.exitCleanlyOnStopSignals();

	const bind = flags.bind ?? DEFAULT_AUTH_BROKER_BIND;
	const token = await ensureTokenFile(getTokenFilePath());
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	const store = await openLocalAuthCredentialStore();
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	// Before the background refresher's first sweep, which refreshes their logins too.
	await loadBrokerExtensionProviders(settings, flags, storage);
	const handle = startAuthBroker({
		storage,
		bind,
		bearerTokens: [token],
		trustProxyHeaders: flags.trustProxyHeaders,
		version: VERSION,
	});
	logger.info("auth-broker listening", { url: handle.url });
	logger.info("auth-broker bearer token loaded", { path: getTokenFilePath(), mode: "0600" });

	// Stopping returns from `serve` and leaves the exit to the process signal handler, which first
	// waits for a refresh still saving a token the provider already rotated. Exiting here would
	// drop that save and leave the store with a spent refresh token.
	const stopped = Promise.withResolvers<void>();
	const shutdown = (signal: NodeJS.Signals): void => {
		logger.info("auth-broker shutting down", { signal });
		void handle
			.close()
			.finally(() => storage.close())
			.then(stopped.resolve, stopped.reject);
	};
	await untilShutdownSignal(shutdown, stopped.promise);
}

async function runLogin(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	if (flags.via && !flags.provider) {
		throw new Error("Usage: omp auth-broker login <provider> --via=user@host (provider required for remote login)");
	}
	if (flags.via && flags.extensions?.length) {
		throw new Error(
			"--extension names a file on this machine and cannot be combined with --via; install it on the broker host",
		);
	}
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	await loadBrokerExtensionProviders(settings, flags);
	const providers = getOAuthProviders();
	// One interface for picker + login prompts; closed before `--via` hands
	// stdin to ssh.
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	let providerArg: string;
	try {
		providerArg =
			flags.provider ??
			(await pickOAuthProvider(
				rl,
				providers.filter(p => isLoginListed(p)),
			));
		if (!providers.some(p => p.id === providerArg)) {
			throw new Error(
				`Unknown OAuth provider '${providerArg}'. Known: ${providers
					.map(p => p.id)
					.sort()
					.join(", ")}`,
			);
		}
		if (!flags.via) {
			await runLocalLogin(rl, providerArg);
			return;
		}
	} finally {
		rl.close();
	}
	await runRemoteLogin(providerArg, flags.via, flags.dryRun ?? false, flags.noExtensions ?? false);
}

const BROKER_CALLBACK_SOCKET_ENV = "OMP_AUTH_BROKER_CALLBACK_SOCKET";

async function runLocalLogin(rl: readline.Interface, provider: string): Promise<void> {
	const callbackSocketPath = process.env[BROKER_CALLBACK_SOCKET_ENV];
	const socketDir = callbackSocketPath ? path.dirname(callbackSocketPath) : undefined;
	// Reserve the directory atomically so no other user can replace the endpoint in /tmp.
	if (socketDir) await fs.mkdir(socketDir, { mode: 0o700 });
	try {
		const store = await openLocalAuthCredentialStore();
		try {
			const storage = new AuthStorage(store);
			await storage.credentials.reload();
			await runTerminalOAuthLogin(rl, storage, provider, { callbackSocketPath });
			process.stdout.write(`\nCredentials saved to ${getAgentDbPath()}\n`);
		} finally {
			store.close();
		}
	} finally {
		if (socketDir) await fs.rmdir(socketDir);
	}
}

/** Forward the provider's browser-facing port to a single-use socket on the broker host. */
export function remoteLoginSshArgs(provider: string, via: string, noExtensions = false): string[] {
	const policy = authPolicyFor(provider);
	const callback = policy?.login?.kind === "oauth-code" ? policy.login.callback : undefined;
	const configurable = callback?.portEnv;
	const port = callback && configurable ? resolveCallbackPort(callback, provider) : policy?.callbackPort;
	if (configurable && port === 0) {
		throw new Error(`${configurable}=0 cannot be forwarded over SSH; choose a fixed port or unset it.`);
	}
	if (!port) {
		throw new Error(
			`No known OAuth callback port for '${provider}'. Use device-code flow on the broker host directly.`,
		);
	}
	const socketPath = `/tmp/omp-oauth-${crypto.randomUUID()}/callback.sock`;
	return [
		"-L",
		`${port}:${socketPath}`,
		"-o",
		"ExitOnForwardFailure=yes",
		via,
		`env ${BROKER_CALLBACK_PORT_ENV}=${port} ${BROKER_CALLBACK_SOCKET_ENV}=${socketPath} ${APP_NAME} auth-broker login ${provider}${noExtensions ? " --no-extensions" : ""}`,
	];
}

async function runRemoteLogin(provider: string, via: string, dryRun: boolean, noExtensions: boolean): Promise<void> {
	const sshArgs = remoteLoginSshArgs(provider, via, noExtensions);
	if (dryRun) {
		process.stdout.write(`ssh ${sshArgs.map(a => (a.includes(" ") ? `'${a}'` : a)).join(" ")}\n`);
		return;
	}
	const sshBin = $which("ssh");
	if (!sshBin) {
		throw new Error("ssh binary not found in PATH");
	}
	const proc = Bun.spawn({
		cmd: [sshBin, ...sshArgs],
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`ssh exited with code ${exitCode}`);
	}
}

async function runLogout(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	let providerArg = flags.provider;
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	try {
		if (!providerArg) {
			const stored = store.listProviders();
			if (stored.length === 0) {
				process.stdout.write("No credentials stored.\n");
				return;
			}
			const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			try {
				providerArg = stored[await pickIndex(rl, "Select a provider to logout:", stored)];
			} finally {
				rl.close();
			}
		}
		await store.deleteAuthCredentials(providerArg, "logged out by user");
		process.stdout.write(`Logged out of ${providerArg}\n`);
	} finally {
		store.close();
	}
}

async function runList(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	await loadBrokerExtensionProviders(settings, flags);
	const providers = getOAuthProviders().filter(p => isLoginListed(p));
	if (flags.json) {
		process.stdout.write(`${JSON.stringify(providers.map(p => ({ id: p.id, name: p.name })))}\n`);
		return;
	}
	process.stdout.write("Available providers:\n\n");
	for (const p of providers) {
		process.stdout.write(`  ${p.id.padEnd(20)} ${p.name}\n`);
	}
}

// ─── CLIProxyAPI import ─────────────────────────────────────────────────

/**
 * Maps the `type` field of a CLIProxyAPI credential JSON to the omp provider id.
 * The filename also encodes the type (e.g. `claude-foo@bar.json`), but the
 * in-file `type` is authoritative — we only fall back to filename if absent.
 */
const CLIPROXY_TYPE_TO_PROVIDER: Record<string, string> = {
	claude: "anthropic",
	codex: "openai-codex",
};

interface CliProxyCredentialJson {
	type?: string;
	access_token?: string;
	refresh_token?: string;
	id_token?: string;
	expired?: string;
	last_refresh?: string;
	email?: string;
	account_id?: string;
	disabled?: boolean;
}

interface ImportPlanEntry {
	sourceFile: string;
	provider: string;
	email: string | null;
	accountId: string | null;
	expiresAt: number;
	disabled: boolean;
	credential: OAuthCredential;
}

function resolveCliProxyProvider(json: CliProxyCredentialJson, filename: string, overrideId?: string): string | null {
	if (overrideId && overrideId.length > 0) return overrideId;
	const typeField = json.type?.trim().toLowerCase();
	if (typeField && CLIPROXY_TYPE_TO_PROVIDER[typeField]) return CLIPROXY_TYPE_TO_PROVIDER[typeField];
	// Fall back to filename prefix: `<type>-<email>.json`
	const base = path.basename(filename, ".json").toLowerCase();
	for (const prefix in CLIPROXY_TYPE_TO_PROVIDER) {
		const providerId = CLIPROXY_TYPE_TO_PROVIDER[prefix];
		if (base.startsWith(`${prefix}-`) || base === prefix) return providerId;
	}
	return null;
}

function parseCliProxyExpiry(raw: string | undefined): number | null {
	if (!raw) return null;
	// CLIProxyAPI writes RFC3339-ish dates. `Date.parse` handles both `Z` and offsets.
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms)) return null;
	return ms;
}

async function collectImportSources(target: string): Promise<string[]> {
	const stat = await fs.stat(target);
	if (stat.isFile()) return [target];
	if (!stat.isDirectory()) {
		throw new Error(`Import source is neither file nor directory: ${target}`);
	}
	const entries = await fs.readdir(target, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (!entry.name.endsWith(".json")) continue;
		files.push(path.join(target, entry.name));
	}
	files.sort();
	return files;
}

async function loadImportPlan(
	target: string,
	overrideProvider: string | undefined,
	includeDisabled: boolean,
): Promise<{ entries: ImportPlanEntry[]; skipped: Array<{ file: string; reason: string }> }> {
	const files = await collectImportSources(target);
	const entries: ImportPlanEntry[] = [];
	const skipped: Array<{ file: string; reason: string }> = [];
	for (const file of files) {
		let json: CliProxyCredentialJson;
		try {
			json = JSON.parse(await fs.readFile(file, "utf8")) as CliProxyCredentialJson;
		} catch (err) {
			skipped.push({ file, reason: `unreadable JSON: ${String(err)}` });
			continue;
		}
		if (json.disabled === true && !includeDisabled) {
			skipped.push({ file, reason: "credential marked disabled (use --include-disabled to import anyway)" });
			continue;
		}
		const provider = resolveCliProxyProvider(json, file, overrideProvider);
		if (!provider) {
			skipped.push({
				file,
				reason: `cannot determine omp provider from type=${json.type ?? "?"} (pass --provider to override)`,
			});
			continue;
		}
		if (!json.access_token || !json.refresh_token) {
			skipped.push({ file, reason: "missing access_token or refresh_token" });
			continue;
		}
		const expiresAt = parseCliProxyExpiry(json.expired);
		if (expiresAt === null) {
			skipped.push({ file, reason: `cannot parse expired=${json.expired ?? "?"}` });
			continue;
		}
		const email = typeof json.email === "string" && json.email.length > 0 ? json.email : null;
		const accountId = typeof json.account_id === "string" && json.account_id.length > 0 ? json.account_id : null;
		const credential: OAuthCredential = {
			type: "oauth",
			access: json.access_token,
			refresh: json.refresh_token,
			expires: expiresAt,
			...(email !== null ? { email } : {}),
			...(accountId !== null ? { accountId } : {}),
		};
		entries.push({
			sourceFile: file,
			provider,
			email,
			accountId,
			expiresAt,
			disabled: json.disabled === true,
			credential,
		});
	}
	return { entries, skipped };
}

function describeImportEntry(entry: ImportPlanEntry): string {
	const ident = entry.email ?? entry.accountId ?? "(no identity)";
	const stale = entry.expiresAt < Date.now() ? " [expired]" : "";
	const disabled = entry.disabled ? " [disabled]" : "";
	return `${entry.provider}: ${ident}${stale}${disabled} from ${entry.sourceFile}`;
}

async function runImport(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const target = flags.source;
	if (!target) {
		throw new Error("Usage: omp auth-broker import <file|dir> [--provider=<id>] [--include-disabled] [--dry-run]");
	}
	const resolvedTarget = path.resolve(target.startsWith("~") ? target.replace(/^~/, os.homedir()) : target);
	const { entries, skipped } = await loadImportPlan(resolvedTarget, flags.provider, flags.includeDisabled === true);

	if (flags.json) {
		process.stdout.write(
			`${JSON.stringify({
				dryRun: flags.dryRun === true,
				imported: flags.dryRun
					? []
					: entries.map(e => ({ provider: e.provider, email: e.email, file: e.sourceFile })),
				plan: entries.map(e => ({
					provider: e.provider,
					email: e.email,
					accountId: e.accountId,
					expiresAt: e.expiresAt,
					disabled: e.disabled,
					file: e.sourceFile,
				})),
				skipped,
			})}\n`,
		);
	}

	if (!flags.json) {
		for (const skip of skipped) {
			process.stdout.write(`${chalk.yellow("skip")} ${skip.file}: ${skip.reason}\n`);
		}
	}

	if (entries.length === 0) {
		if (!flags.json) process.stdout.write(`No importable credentials in ${resolvedTarget}.\n`);
		return;
	}

	if (flags.dryRun === true) {
		if (!flags.json) {
			process.stdout.write(`Dry run — would import ${entries.length} credential(s):\n`);
			for (const entry of entries) process.stdout.write(`  ${describeImportEntry(entry)}\n`);
		}
		return;
	}

	const brokerConfig = await resolveAuthBrokerConfig();
	if (brokerConfig) {
		const client = new AuthBrokerClient({ url: brokerConfig.url, token: brokerConfig.token });
		for (const entry of entries) {
			try {
				await client.uploadCredential(entry.provider, entry.credential);
				if (!flags.json) {
					process.stdout.write(`${chalk.green("uploaded")} ${describeImportEntry(entry)} → ${brokerConfig.url}\n`);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (flags.json) {
					process.stdout.write(`${JSON.stringify({ error: message, file: entry.sourceFile })}\n`);
				} else {
					process.stdout.write(`${chalk.red("failed")} ${describeImportEntry(entry)}: ${message}\n`);
				}
				process.exitCode = 1;
			}
		}
		return;
	}

	const store = await openLocalAuthCredentialStore();
	try {
		for (const entry of entries) {
			await store.upsertAuthCredential(entry.provider, entry.credential);
			if (!flags.json) process.stdout.write(`${chalk.green("imported")} ${describeImportEntry(entry)}\n`);
		}
	} finally {
		store.close();
	}
}

// ─── Migrate: local SQLite + env → broker ──────────────────────────────

/** Renewed while a login moves; a killed migrate keeps other omp processes from refreshing it only this long. */
const MIGRATE_LEASE_TTL_MS = 60_000;
const MIGRATE_LEASE_RENEW_MS = 15_000;
const MIGRATE_LEASE_OWNER_PREFIX = "auth-broker-migrate:";

interface MigratePlanEntry {
	source: "local-sqlite" | "env";
	provider: string;
	credential: AuthCredential;
	identity: string;
	/** Local row of an OAuth login, retired once the broker owns it. */
	oauthRowId?: number;
}

interface MigrateSkip {
	source: "local-sqlite" | "env";
	provider: string;
	identity: string;
	reason: string;
}

function credentialIdentity(provider: string, credential: AuthCredential): string {
	if (credential.type === "api_key") return "(api key)";
	const base = credential.email ?? credential.accountId ?? credential.projectId ?? `<${provider} oauth>`;
	return credential.orgId ? `${base} (${credential.orgName ?? credential.orgId})` : base;
}

/**
 * Whether the broker's snapshot already holds this credential. An OAuth row is
 * held when a broker row is the same account; that only previews a dry run,
 * since the broker itself decides on a real one. API keys collapse to a single
 * one per provider.
 */
function brokerAlreadyHas(
	existing: readonly AuthCredentialSnapshotEntry[],
	provider: string,
	credential: AuthCredential,
): boolean {
	return existing.some(entry => {
		if (entry.provider !== provider) return false;
		if (credential.type === "api_key") return entry.credential.type === "api_key";
		return (
			entry.credential.type === "oauth" &&
			(matchesReplacementCredential(provider, entry.credential, entry.identityKey, credential) ||
				isSameOAuthAccount(entry.credential, credential))
		);
	});
}

/** Ask the broker to adopt a login; an error that leaves the outcome open says how to settle it. */
async function requestAdoption(
	client: AuthBrokerClient,
	request: CredentialAdoptRequest,
): Promise<CredentialAdoptResponse> {
	try {
		return await client.adoptCredential(request);
	} catch (error) {
		// Only these are the broker refusing the request itself. Any other status can come from a
		// proxy answering a retry, after the first attempt already reached the broker.
		if (
			error instanceof AuthBrokerError &&
			(error.status === 400 || error.status === 401 || error.status === 403 || isBrokerNoRouteBody(error.body))
		) {
			throw error;
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`the broker did not say whether it took this login (${message}). Run migrate again to settle it; until then the local login may no longer work`,
		);
	}
}

function heldByBroker(provider: string): string {
	return `the broker already has a login for this account; the local one is still active (\`omp auth-broker logout ${provider}\` removes the local ${provider} logins)`;
}

function blockedByBrokerKey(provider: string): string {
	return `the broker already has an API key for ${provider}; the local login is still active. Remove that key on the broker to move this login`;
}

function rejectedLogin(provider: string): string {
	return `its refresh token no longer works; run /login ${provider} in omp to sign in again`;
}

/**
 * Run `move` on the local OAuth login in row `rowId`, then disable that row:
 * refresh tokens rotate, so only one store may keep the login. The row stays
 * active when `move` throws or returns why there was nothing to move. Its
 * refresh lease is held throughout, so no local omp rotates the token meanwhile.
 */
async function retireAfter(
	localStore: SqliteAuthCredentialStore,
	provider: string,
	rowId: number,
	move: (credential: OAuthCredential, leaseOwner: string) => Promise<string | undefined>,
): Promise<string | undefined> {
	const owner = `${MIGRATE_LEASE_OWNER_PREFIX}${crypto.randomUUID()}`;
	// A refresher whose lease lapsed recently may have spent the stored token and still be saving its successor.
	// A migrate that died holding the lease never does.
	const holder = localStore.getCredentialRefreshLeaseHolder(rowId);
	if (
		(holder &&
			!holder.owner.startsWith(MIGRATE_LEASE_OWNER_PREFIX) &&
			Date.now() - holder.expiresAtMs < OAUTH_REFRESH_STALLED_OWNER_MS) ||
		!localStore.tryAcquireCredentialRefreshLease(rowId, owner, Date.now() + MIGRATE_LEASE_TTL_MS)
	) {
		throw new Error("another omp process is refreshing or moving this login; run migrate again in a few minutes");
	}
	const renewal = setInterval(() => {
		try {
			localStore.renewCredentialRefreshLease(rowId, owner, Date.now() + MIGRATE_LEASE_TTL_MS);
		} catch (error) {
			// Three more renewals fit before the lease lapses.
			logger.debug("auth-broker migrate could not renew its refresh lease", { error: String(error) });
		}
	}, MIGRATE_LEASE_RENEW_MS);
	try {
		// The row may have been refreshed or removed since it was planned.
		const credential = localStore.listAuthCredentials(provider).find(row => row.id === rowId)?.credential;
		const serialized = credential && serializeCredential(provider, credential);
		if (credential?.type !== "oauth" || !serialized) throw new Error("the local login changed; run migrate again");

		const skipped = await move(credential, owner);
		if (skipped !== undefined) return skipped;
		const retired = localStore.tryDisableAuthCredentialIfMatches(
			rowId,
			serialized.data,
			"replaced by its copy on the auth broker",
			{ owner, nowMs: Date.now() },
		);
		if (!retired) {
			throw new Error("the broker has this login, but the local one changed during the move and was not retired");
		}
		return undefined;
	} finally {
		clearInterval(renewal);
		localStore.releaseCredentialRefreshLease(rowId, owner);
	}
}

/**
 * Hand the local OAuth login in row `rowId` to the broker and retire it here.
 * Returns why there was nothing to move, or `undefined` once it moved.
 */
async function transferOAuthLogin(
	client: AuthBrokerClient,
	localStore: SqliteAuthCredentialStore,
	openLocalAuth: () => Promise<AuthStorage>,
	provider: string,
	rowId: number,
): Promise<string | undefined> {
	try {
		return await retireAfter(localStore, provider, rowId, async (credential, owner) => {
			const { outcome, reason } = await requestAdoption(client, {
				provider,
				credential,
				sourceLease: { credentialId: rowId, owner },
			});
			const detail = reason ? ` (${reason})` : "";
			switch (outcome) {
				case "adopted":
					return undefined;
				case "same-store":
					return "the broker serves this same database";
				case "held":
					// Only an API key in the way comes with a reason.
					return reason ? blockedByBrokerKey(provider) : heldByBroker(provider);
				case "rejected":
					throw new Error(rejectedLogin(provider));
				case "unserved":
					throw new Error(`the broker does not serve ${provider}${detail}; the local login was kept`);
				case "failed":
					throw new Error(`the broker could not refresh this login${detail}; the local login was kept`);
			}
		});
	} catch (error) {
		if (!(error instanceof AuthBrokerError && isBrokerNoRouteBody(error.body))) throw error;
		return await transferByUpload(client, localStore, await openLocalAuth(), provider, rowId);
	}
}

/**
 * {@link transferOAuthLogin} for a broker without the adopt route, i.e. omp
 * 19.9.0 and older; delete this once those brokers no longer matter.
 *
 * The login is always refreshed here first. That proves it works, gives the
 * broker a token it need not refresh for a while, and makes any copy an earlier
 * run or an older omp left on the broker a stale one, to be replaced. The local
 * login stays the working one until the broker serves the new token, so a run
 * cut short at any point can simply be repeated.
 */
async function transferByUpload(
	client: AuthBrokerClient,
	localStore: SqliteAuthCredentialStore,
	localAuth: AuthStorage,
	provider: string,
	rowId: number,
): Promise<string | undefined> {
	const brokerRows = async (): Promise<AuthCredentialSnapshotEntry[]> => {
		const result = await client.fetchSnapshot();
		if (result.status !== 200) throw new Error("Auth broker returned no snapshot");
		return result.snapshot.credentials.filter(entry => entry.provider === provider);
	};
	const copyIn = (rows: readonly AuthCredentialSnapshotEntry[], credential: OAuthCredential) =>
		rows.find(entry => entry.credential.type === "oauth" && entry.credential.access === credential.access);
	/** Why the broker's own credentials, leaving out a copy of this login, stand in the way of an upload. */
	const obstacle = (rows: readonly AuthCredentialSnapshotEntry[], credential: OAuthCredential, copyId?: number) => {
		const others = rows.filter(entry => entry.id !== copyId);
		if (brokerAlreadyHas(others, provider, credential)) return heldByBroker(provider);
		// An upload would disable the broker's key.
		if (others.some(entry => entry.credential.type === "api_key")) return blockedByBrokerKey(provider);
		return undefined;
	};

	const current = localStore.listAuthCredentials(provider).find(row => row.id === rowId)?.credential;
	if (current?.type !== "oauth") throw new Error("the local login changed; run migrate again");
	const before = await brokerRows();
	const stale = copyIn(before, current);
	const blocked = obstacle(before, current, stale?.id);
	if (blocked) return blocked;
	try {
		await localAuth.oauth.refreshStored(provider, {
			credentialId: rowId,
			credentialFromRow: credential => credential,
			forceRefresh: true,
			// Outlasts the exchange, so a slow provider is not reported as a failure while it still answers.
			refreshTimeoutMs: OAUTH_REFRESH_STALLED_OWNER_MS,
			refresh: (credential, signal) => refreshBrokerOAuthCredential(provider, credential, signal),
		});
	} catch (error) {
		if (isDefinitiveOAuthFailure(error)) {
			throw new Error(
				`${rejectedLogin(provider)}, unless an earlier run already gave this login to the broker and it works there`,
			);
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`could not refresh this login (${message}); the local login was kept`);
	}

	return await retireAfter(localStore, provider, rowId, async credential => {
		const rows = await brokerRows();
		// Only this store should have the new token yet, so a broker that shows it reads this very database.
		if (copyIn(rows, credential)) {
			return "the broker already shows this login's current token, most likely because it serves this same database; nothing was moved";
		}
		const newlyBlocked = obstacle(rows, credential, stale?.id);
		if (newlyBlocked) return newlyBlocked;

		let uploadedId: number | undefined;
		let uploadError: unknown;
		try {
			const { entries } = await client.uploadCredential(provider, credential);
			uploadedId = copyIn(entries, credential)?.id;
		} catch (error) {
			uploadError = error;
		}
		let served: AuthCredentialSnapshotEntry | undefined;
		try {
			const after = await brokerRows();
			// By id where known: the broker may already have refreshed a short-lived token.
			served = uploadedId === undefined ? copyIn(after, credential) : after.find(entry => entry.id === uploadedId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`the broker did not say whether it has this login (${message}); the local login was kept. Run migrate again to finish`,
			);
		}
		if (!served) throw uploadError ?? new Error(`the broker does not serve ${provider}; the local login was kept`);
		if (stale && stale.id !== served.id) {
			// A login without an identity is stored beside its stale copy instead of over it.
			try {
				await client.disableCredential(stale.id, "replaced by newer credential");
			} catch (error) {
				logger.debug("auth-broker migrate left a stale copy on the broker", { provider, error: String(error) });
			}
		}
		return undefined;
	});
}

async function runMigrate(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const brokerConfig = await resolveAuthBrokerConfig();
	if (!brokerConfig) {
		throw new Error(
			"OMP_AUTH_BROKER_URL must be set (or `auth.broker.url` in config.yml). `migrate` uploads local credentials to a configured broker.",
		);
	}
	if (flags.fromLocal !== true) {
		throw new Error(
			"`omp auth-broker migrate` requires an explicit source. Pass `--from-local` to migrate from the local SQLite store and env vars.",
		);
	}

	const client = new AuthBrokerClient({ url: brokerConfig.url, token: brokerConfig.token });
	const snapshotResult = await client.fetchSnapshot();
	if (snapshotResult.status !== 200) throw new Error("Auth broker returned no snapshot");
	const existing = snapshotResult.snapshot.credentials;

	const plan: MigratePlanEntry[] = [];
	const skipped: MigrateSkip[] = [];

	// 1. Local SQLite rows.
	const localDbPath = getAgentDbPath();
	const localStore = await SqliteAuthCredentialStore.open(localDbPath);
	const plannedApiKeyProviders = new Set<string>();
	try {
		for (const row of localStore.listAuthCredentials()) {
			// Skip placeholder sentinels that pi-ai treats as "authenticated via
			// out-of-band mechanism" (Bedrock/Vertex `<authenticated>`). They
			// aren't real keys and uploading them would store garbage on the
			// broker. Mirrors the env-var path's guard below.
			if (row.credential.type === "api_key" && row.credential.key === "<authenticated>") {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity: "(api key)",
					reason: "placeholder sentinel '<authenticated>' is not a real key",
				});
				continue;
			}
			const identity = credentialIdentity(row.provider, row.credential);
			if (providerDeviceBound(row.provider)) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "login is bound to this machine's key and never leaves it",
				});
				continue;
			}
			if (row.credential.type === "oauth" && flags.includeOauth !== true) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "OAuth from local SQLite skipped by default (use --include-oauth)",
				});
				continue;
			}
			// For OAuth only the broker can tell a move cut short from a login of its own.
			if (
				(row.credential.type === "api_key" || flags.dryRun === true) &&
				brokerAlreadyHas(existing, row.provider, row.credential)
			) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "already on broker",
				});
				continue;
			}
			if (row.credential.type === "api_key" && plannedApiKeyProviders.has(row.provider)) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "another local api_key for this provider already planned",
				});
				continue;
			}
			if (row.credential.type === "api_key") plannedApiKeyProviders.add(row.provider);
			plan.push({
				source: "local-sqlite",
				provider: row.provider,
				credential: row.credential,
				identity,
				oauthRowId: row.credential.type === "oauth" ? row.id : undefined,
			});
		}
	} finally {
		localStore.close();
	}

	// 2. Env-var API keys (opt-in).
	if (flags.includeEnv === true) {
		for (const provider of listProvidersWithEnvKey()) {
			const envValue = getEnvApiKey(provider);
			if (!envValue) continue;
			if (envValue === "<authenticated>") continue; // Bedrock/Vertex sentinels — not literal keys.
			const credential: AuthCredential = { type: "api_key", key: envValue };
			if (brokerAlreadyHas(existing, provider, credential)) {
				skipped.push({
					source: "env",
					provider,
					identity: "(api key)",
					reason: "already on broker (provider has an api_key)",
				});
				continue;
			}
			// Also skip if local SQLite already produced an entry for this provider in this batch.
			if (plan.some(p => p.provider === provider && p.credential.type === "api_key")) {
				skipped.push({
					source: "env",
					provider,
					identity: "(api key)",
					reason: "local SQLite already supplied an api_key for this provider",
				});
				continue;
			}
			plan.push({ source: "env", provider, credential, identity: "(api key)" });
		}
	}

	if (flags.json) {
		process.stdout.write(
			`${JSON.stringify({
				dryRun: flags.dryRun === true,
				plan: plan.map(p => ({ source: p.source, provider: p.provider, identity: p.identity })),
				skipped,
			})}\n`,
		);
	} else {
		for (const skip of skipped) {
			process.stdout.write(
				`${chalk.yellow("skip")} [${skip.source}] ${skip.provider} ${skip.identity}: ${skip.reason}\n`,
			);
		}
	}

	if (plan.length === 0) {
		if (!flags.json) process.stdout.write("Nothing to migrate.\n");
		return;
	}

	if (flags.dryRun === true) {
		if (!flags.json) {
			process.stdout.write(`Dry run — would upload ${plan.length} credential(s):\n`);
			for (const entry of plan) {
				process.stdout.write(`  [${entry.source}] ${entry.provider} ${entry.identity}\n`);
			}
		}
		return;
	}

	const transferStore = await SqliteAuthCredentialStore.open(localDbPath);
	let localAuth: AuthStorage | undefined;
	/** Set up on first use: only a broker without the adopt route needs logins refreshed here. */
	const openLocalAuth = async (): Promise<AuthStorage> => {
		if (localAuth) return localAuth;
		const settings = await resolveEffectiveSettings();
		applyUnpausedProviders(settings);
		await loadBrokerExtensionProviders(settings, flags);
		return (localAuth = createBrokerAuthStorage(transferStore));
	};
	try {
		for (const entry of plan) {
			try {
				if (entry.oauthRowId === undefined) {
					await client.uploadCredential(entry.provider, entry.credential);
				} else {
					const reason = await transferOAuthLogin(
						client,
						transferStore,
						openLocalAuth,
						entry.provider,
						entry.oauthRowId,
					);
					if (reason !== undefined) {
						process.stdout.write(
							flags.json
								? `${JSON.stringify({ skipped: reason, provider: entry.provider })}\n`
								: `${chalk.yellow("skip")} [${entry.source}] ${entry.provider} ${entry.identity}: ${reason}\n`,
						);
						continue;
					}
				}
				if (!flags.json) {
					const retired = entry.oauthRowId === undefined ? "" : " (local login retired)";
					process.stdout.write(
						`${chalk.green("uploaded")} [${entry.source}] ${entry.provider} ${entry.identity}${retired}\n`,
					);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (flags.json) {
					process.stdout.write(`${JSON.stringify({ error: message, provider: entry.provider })}\n`);
				} else {
					process.stdout.write(`${chalk.red("failed")} [${entry.source}] ${entry.provider}: ${message}\n`);
				}
				process.exitCode = 1;
			}
		}
	} finally {
		// Closing through the storage waits for a refresh that is still saving its token.
		(localAuth ?? transferStore).close();
	}
}

async function runStatus(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const cfg = await resolveAuthBrokerConfig();
	if (!cfg) {
		const message = "No auth-broker configured (set OMP_AUTH_BROKER_URL to enable).";
		if (flags.json) process.stdout.write(`${JSON.stringify({ ok: false, reason: "not_configured" })}\n`);
		else process.stdout.write(`${chalk.yellow(message)}\n`);
		return;
	}
	const client = new AuthBrokerClient({ url: cfg.url, token: cfg.token });
	try {
		const health = await client.healthz();
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ url: cfg.url, ...health, clientVersion: VERSION })}\n`);
		} else {
			const skew =
				health.version !== undefined && health.version !== VERSION
					? ` ${chalk.yellow(`differs from this omp (${VERSION})`)}`
					: "";
			process.stdout.write(`${chalk.green("OK")} ${cfg.url} (version=${health.version ?? "unknown"})${skew}\n`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, url: cfg.url, error: message })}\n`);
		} else {
			process.stdout.write(`${chalk.red("FAILED")} ${cfg.url}: ${message}\n`);
		}
		process.exitCode = 1;
	}
}

export async function runAuthBrokerCommand(cmd: AuthBrokerCommandArgs): Promise<void> {
	switch (cmd.action) {
		case "serve":
			await runServe(cmd.flags);
			return;
		case "token":
			await printTokenFile(getTokenFilePath(), cmd.flags);
			return;
		case "login":
			await runLogin(cmd.flags);
			return;
		case "logout":
			await runLogout(cmd.flags);
			return;
		case "import":
			await runImport(cmd.flags);
			return;
		case "migrate":
			await runMigrate(cmd.flags);
			return;
		case "status":
			await runStatus(cmd.flags);
			return;
		case "list":
			await runList(cmd.flags);
			return;
		default: {
			// Exhaustive check.
			const _exhaustive: never = cmd.action;
			throw new Error(`Unknown auth-broker action: ${String(_exhaustive)}`);
		}
	}
}

export { ACTIONS as AUTH_BROKER_ACTIONS };

// Touch `$` so Bun's tree-shaker keeps the shell helper imported (used by future verbs).
void $;
