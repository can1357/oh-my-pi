/**
 * Resolve auth-broker connection configuration for the local omp client.
 *
 * This is a thin coding-agent wrapper around the shared resolver in
 * `@oh-my-pi/pi-ai/auth-broker/discover` that preserves the process-lifetime
 * memoization expected by the CLI and injects the full `resolveConfigValue`
 * (including `!command` config indirection) from coding-agent's config layer.
 *
 * Precedence (highest first):
 *   1. `OMP_AUTH_BROKER_URL` / `OMP_AUTH_BROKER_TOKEN` env vars.
 *   2. `auth.broker.url` / `auth.broker.token` in `~/.omp/agent/config.yml`
 *      (hidden from the settings UI; `!command` resolution supported).
 *   3. Token file `~/.omp/auth-broker.token` (paired with URL from env or config).
 *
 * Returns null when no broker URL is configured — caller falls back to the
 * local SQLite store.
 *
 * Session discovery uses the already-loaded main config for the connection
 * and encryption, and effective Settings for account routing.
 */

import * as path from "node:path";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import {
	type AuthAccountPolicyConfig,
	type AuthBrokerClientConfig,
	type AuthBrokerStartupRetry,
	AuthBrokerStartupError,
	type DiscoverAuthStorageOptions,
	discoverAuthStorageWithConfig,
	getAuthBrokerTokenFilePath,
	loadAuthAccountPolicyConfig,
	openAuthCredentialStore,
	type PersistedAuthSettings,
	readPersistedAuthSettings,
	resolveAuthBrokerConfig as resolveAuthBrokerConfigShared,
} from "@oh-my-pi/pi-ai/auth-broker/discover";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { providerDeviceBound } from "@oh-my-pi/pi-catalog/compat/auth";
import { getAgentDbPath, getAgentDir, isInteractiveHost, logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { combine, effectsSettings, type ScopeLike } from "../config/registry";
import { resolveConfigValue } from "../config/resolve-config-value";
import { Settings } from "../config/settings";
import type { AuthStorage } from "./auth-storage";

import {
	cfgAuthAccountPolicies,
	cfgOperatorUnpausedProviders,
	cfgUsageRefreshInterval,
	usageRefreshIntervalMs,
} from "../config/model-settings";
import { cfgRetryUsageReservePct } from "./settings";

export { type AuthBrokerClientConfig, getAuthBrokerTokenFilePath };

type AuthDiscoveryOptions = Omit<DiscoverAuthStorageOptions, "agentDir" | "configValueResolver">;

interface OpenedAuthConfig {
	agentDir: string;
	brokerConfig: AuthBrokerClientConfig | null;
	persistedSettings?: PersistedAuthSettings;
	storeOptions?: Pick<AuthDiscoveryOptions, "accountPool" | "cachePath" | "sourceLabel">;
}

const AUTH_OPEN_CONFIG = Symbol("auth.openConfig");

interface DiscoveredAuthStorage extends AuthStorage {
	[AUTH_OPEN_CONFIG]?: OpenedAuthConfig;
}

/**
 * Directory of the local credential database that stores `provider`'s (credential-store id) logins
 * for a session opened by session discovery: always without a broker, and with one only for a
 * provider the broker does not serve (see {@link providerStoredOnThisMachine}).
 */
export async function localAuthStoreDir(storage: AuthStorage, provider: string): Promise<string | undefined> {
	const opened = (storage as DiscoveredAuthStorage)[AUTH_OPEN_CONFIG];
	if (!opened) return undefined;
	if (opened.brokerConfig === null) return opened.agentDir;
	return (await providerStoredOnThisMachine(provider, opened.agentDir)) ? opened.agentDir : undefined;
}

/** Never let an injected scope or a child overlay redirect a different agent directory's credentials. */
function persistedRoot(settings: Settings, agentDir: string): Settings | undefined {
	const parent = settings.overlayParent();
	if (parent) return persistedRoot(parent, agentDir);
	return path.resolve(settings.getAgentDir()) === path.resolve(agentDir) ? settings : undefined;
}

function readAuthSettings(root: Settings | undefined): PersistedAuthSettings | undefined {
	const raw = root?.getPersistedGlobalSettings();
	return raw && readPersistedAuthSettings(raw);
}

function sameBrokerSettings(previous: PersistedAuthSettings | undefined, next: PersistedAuthSettings | undefined) {
	return previous?.url === next?.url && previous?.token === next?.token;
}

/** Where auth discovery reads effective settings from; see {@link loadEffectiveAuthAccountPolicyConfig}. */
export interface EffectiveSettingsScope {
	/** Already-resolved settings; wins over every other source. */
	settings?: Settings;
	cwd?: string;
	agentDir?: string;
}

/**
 * Resolve the settings auth discovery must honor: the explicit instance, else the
 * global instance when it targets the same agent dir (and cwd, when given), else a
 * read-only load so `--config`/`PI_CONFIG_FILES`/project overlays still apply.
 */
export async function resolveEffectiveSettings({
	settings,
	cwd,
	agentDir = getAgentDir(),
}: EffectiveSettingsScope = {}): Promise<Settings> {
	if (settings) return settings;
	const current = await Settings.current;
	if (
		current &&
		current.getAgentDir() === path.normalize(agentDir) &&
		(cwd === undefined || current.getCwd() === path.normalize(cwd))
	) {
		return current;
	}
	return Settings.loadReadOnly({ cwd, agentDir });
}

/** Resolve `auth.accountPolicies` + `retry.usageReservePct` from effective settings (SDK discovery, auth-gateway). */
export async function loadEffectiveAuthAccountPolicyConfig(
	scope: EffectiveSettingsScope = {},
): Promise<AuthAccountPolicyConfig> {
	const settings = await resolveEffectiveSettings(scope);
	return loadAuthAccountPolicyConfig({
		accountPolicies: cfgAuthAccountPolicies.get(settings),
		usageReservePct: cfgRetryUsageReservePct.get(settings),
	});
}

/**
 * Process-lifetime memo for {@link resolveAuthBrokerConfig}. Keyed on the env
 * inputs (plus agent dir, which decides which config.yml is read) so tests
 * that flip `OMP_AUTH_BROKER_*` between cases still observe the change, while
 * repeated resolution within one CLI invocation (startup, subagent sessions)
 * skips the config.yml read and any `!command` token resolution.
 */
let cachedConfigKey: string | null = null;
let cachedConfigPromise: Promise<AuthBrokerClientConfig | null> | null = null;

/**
 * Read broker configuration. Returns null when the URL is missing
 * (broker disabled — local store is used). Throws when URL is set but no
 * token is available — the caller cannot fall back silently because the
 * user explicitly asked to use the broker.
 *
 * Successful resolutions (including "no broker configured") are memoized for
 * the process lifetime; failures are not, so a missing token can be fixed and
 * retried. Concurrent callers share one in-flight resolution.
 */
export function resolveAuthBrokerConfig(): Promise<AuthBrokerClientConfig | null> {
	const key = `${process.env.OMP_AUTH_BROKER_URL ?? ""}\u0000${process.env.OMP_AUTH_BROKER_TOKEN ?? ""}\u0000${getAgentDir()}`;
	if (cachedConfigPromise && cachedConfigKey === key) return cachedConfigPromise;
	const promise = resolveAuthBrokerConfigShared({
		agentDir: getAgentDir(),
		configValueResolver: resolveConfigValue,
	});
	cachedConfigKey = key;
	cachedConfigPromise = promise;
	promise.catch(() => {
		if (cachedConfigPromise === promise) {
			cachedConfigPromise = null;
			cachedConfigKey = null;
		}
	});
	return promise;
}

/**
 * Where `provider`'s (credential-store id) logins are stored, for the "Credentials saved to …" /
 * "Credential removed from …" lines after login and logout: the auth broker, or this machine's
 * agent.db without a broker, for a `device-bound` provider, or for a provider the broker would
 * not serve (see `HybridAuthCredentialStore`).
 */
export async function credentialStoreLabel(provider: string): Promise<string> {
	const broker = await resolveAuthBrokerConfig();
	if (!broker || (await providerStoredOnThisMachine(provider))) return getAgentDbPath();
	return `auth broker ${broker.url}`;
}

/**
 * Whether `provider`'s (credential-store id) logins stay in this machine's agent.db although an
 * auth broker is configured: a `device-bound` provider, or one recorded as broker-local (the same
 * routing as `HybridAuthCredentialStore`).
 */
export async function providerStoredOnThisMachine(provider: string, agentDir?: string): Promise<boolean> {
	if (providerDeviceBound(provider)) return true;
	const local = await SqliteAuthCredentialStore.open(getAgentDbPath(agentDir));
	try {
		return local.listBrokerLocalProviders().includes(provider);
	} finally {
		local.close();
	}
}

/** Settings a long-lived auth storage follows (see {@link createAuthStorageSettingsSync}). */
const cfgAuthStorageSettings = combine({
	accountPolicies: cfgAuthAccountPolicies,
	usageReservePct: cfgRetryUsageReservePct,
	unpausedProviders: cfgOperatorUnpausedProviders,
	usageRefreshInterval: cfgUsageRefreshInterval,
});

/**
 * Applies the operator's `auth.unpausedProviders` (never a project layer's) to this process.
 * The pause set is process-wide: while a settings instance drives effects (`bindEffects`), its
 * effect owns it and other instances leave it alone. Commands that build auth storage from
 * read-only or resolved settings, with nothing bound, call this themselves, or the providers
 * stay paused there. Loaded credential pools refilter on their next read, so order does not matter.
 */
export function applyUnpausedProviders(settings: Settings): void {
	const owner = effectsSettings();
	if (owner !== undefined && owner !== settings) return;
	setUnpausedProviders(cfgOperatorUnpausedProviders.get(settings));
}

/** Live link between settings and a long-lived `AuthStorage`; see {@link createAuthStorageSettingsSync}. */
export interface AuthStorageSettingsSync {
	/** Resolves once every change delivered so far has been applied (or logged as failed). */
	settled(): Promise<void>;
	/** Stops following settings; session scopes stop on dispose without it. */
	stop(): void;
}

/**
 * Keeps a long-lived `authStorage` in step with the auth settings of `scope`:
 * - `auth.accountPolicies` / `retry.usageReservePct` re-apply account routing policy.
 * - `auth.unpausedProviders` (operator layers only) re-applies which paused providers are back
 *   on — loaded credential pools refilter on their next read — and refreshes `modelRegistry`'s
 *   catalog for each newly unpaused provider, as a login does.
 * - On main-config `auth.broker.url` / `auth.broker.token` edits, flush staged
 *   writes and resolve the connection from the adopted global layer. Project,
 *   `--config` and runtime layers never redirect credentials.
 *
 * Changes apply in order (broker, then policies, then paused providers within one change); a failing
 * change is logged and leaves the current configuration active.
 */
export function createAuthStorageSettingsSync(
	scope: ScopeLike,
	authStorage: AuthStorage,
	modelRegistry?: Pick<ModelRegistry, "refreshProvider">,
): AuthStorageSettingsSync {
	const settings = "settings" in scope ? scope.settings : scope;
	const opened = (authStorage as DiscoveredAuthStorage)[AUTH_OPEN_CONFIG];
	const agentDir = opened?.agentDir ?? settings.getAgentDir();
	const root = persistedRoot(settings, agentDir);
	const initialSettings = readAuthSettings(root);
	let attemptedSettings = opened?.persistedSettings ?? initialSettings;
	let observedSettings = attemptedSettings;
	let activeBroker = opened?.brokerConfig;
	let pending: Promise<void> = Promise.resolve();

	const applyPolicies = async () => {
		try {
			authStorage.setAccountPolicies(await loadEffectiveAuthAccountPolicyConfig({ settings }));
		} catch (error) {
			logger.warn("Account policy change not applied; keeping the previous policy", { error: String(error) });
		}
	};

	const applyBroker = async (source: Settings) => {
		try {
			// Persist a staged edit before using it. Flush may adopt newer disk values.
			await source.flush();
			const persistedSettings = readAuthSettings(source);
			if (!persistedSettings || sameBrokerSettings(attemptedSettings, persistedSettings)) return;
			attemptedSettings = persistedSettings;
			// Drop the standalone CLI memo so later lookups see the committed edit.
			cachedConfigPromise = null;
			cachedConfigKey = null;
			const next = await resolveAuthBrokerConfigShared({
				agentDir,
				persistedSettings,
				configValueResolver: resolveConfigValue,
			});
			if (activeBroker !== undefined && activeBroker?.url === next?.url && activeBroker?.token === next?.token) {
				if (opened) opened.persistedSettings = persistedSettings;
				return;
			}
			const { store, sourceLabel } = await openAuthCredentialStore({
				...opened?.storeOptions,
				brokerConfig: next,
				agentDir,
				persistedSettings,
			});
			await authStorage.replaceStore(store, { sourceLabel });
			activeBroker = next;
			if (opened) {
				opened.brokerConfig = next;
				opened.persistedSettings = persistedSettings;
			}
			logger.info("Auth credential store switched after broker settings change", { source: sourceLabel });
		} catch (error) {
			logger.warn("Auth broker change not applied; keeping the current credential store", {
				error: String(error),
			});
		}
	};

	const applyUnpaused = async (added: readonly string[]) => {
		applyUnpausedProviders(settings);
		if (!modelRegistry) return;
		try {
			await Promise.all(added.map(provider => modelRegistry.refreshProvider(provider, "online")));
		} catch (error) {
			logger.warn("Model list refresh after unpausing a provider failed", { error: String(error) });
		}
	};

	let active = true;
	let brokerCheckQueued = false;
	const queueBrokerCheck = () => {
		if (!root || brokerCheckQueued) return;
		brokerCheckQueued = true;
		queueMicrotask(() => {
			brokerCheckQueued = false;
			if (!active) return;
			const next = readAuthSettings(root);
			if (sameBrokerSettings(observedSettings, next)) return;
			observedSettings = next;
			pending = pending.then(() => applyBroker(root));
		});
	};
	// Watch the global layer even when a higher layer masks its effective setting value.
	const stopLayers = initialSettings ? root?.onLayersChange(queueBrokerCheck) : undefined;
	if (!sameBrokerSettings(observedSettings, initialSettings)) queueBrokerCheck();

	authStorage.usage.setRefreshInterval(usageRefreshIntervalMs(settings));
	const stopPolicies = cfgAuthStorageSettings.listen(settings, (next, previous) => {
		const policiesChanged =
			next.usageReservePct !== previous.usageReservePct ||
			!Bun.deepEquals(next.accountPolicies, previous.accountPolicies);
		const unpausedChanged = !Bun.deepEquals(next.unpausedProviders, previous.unpausedProviders);
		const unpausedAdded = next.unpausedProviders.filter(provider => !previous.unpausedProviders.includes(provider));
		if (next.usageRefreshInterval !== previous.usageRefreshInterval) {
			authStorage.usage.setRefreshInterval(usageRefreshIntervalMs(settings));
		}
		pending = pending.then(async () => {
			if (policiesChanged) await applyPolicies();
			if (unpausedChanged) await applyUnpaused(unpausedAdded);
		});
		return pending;
	});
	const stop = () => {
		active = false;
		stopLayers?.();
		stopPolicies();
	};
	if ("settings" in scope) scope.addDisposer?.(stop);
	return { settled: () => pending, stop };
}

/**
 * Create an AuthStorage instance, using the broker when configured and falling
 * back to the local SQLite store otherwise. Delegates to the shared resolver in
 * pi-ai so the CLI, subagents, and the catalog generator all see the same
 * credentials.
 *
 * Default `agentDir` is the current configured agent directory. Interactive omp
 * fails at once when the broker is unreachable rather than hold the user for the
 * startup retry window; every other host retries and says so once on stderr.
 */
export async function discoverAuthStorage(
	agentDir: string = getAgentDir(),
	options?: AuthDiscoveryOptions,
): Promise<AuthStorage> {
	const interactive = isInteractiveHost();
	const { storage, brokerConfig } = await discoverAuthStorageWithConfig({
		retryUnreachableBroker: !interactive,
		onBrokerRetry: interactive ? undefined : authBrokerWaitNotice(),
		...options,
		agentDir,
		configValueResolver: resolveConfigValue,
	});
	const config: OpenedAuthConfig = {
		agentDir,
		brokerConfig,
		persistedSettings: options?.persistedSettings,
		storeOptions: options && {
			accountPool: options.accountPool,
			cachePath: options.cachePath,
			sourceLabel: options.sourceLabel,
		},
	};
	Object.defineProperty(storage, AUTH_OPEN_CONFIG, { value: config });
	return storage;
}

/**
 * Create an AuthStorage instance.
 *
 * Default: local SQLite store at `<agentDir>/agent.db`.
 *
 * Broker mode: when `OMP_AUTH_BROKER_URL` is set, credentials are pulled from
 * a remote auth-broker over the wire. Refresh tokens never leave the broker;
 * the client receives access tokens with `refresh = "__remote__"` and calls
 * back into the broker through the {@link AuthStorageOptions.refreshOAuthCredential}
 * override to re-mint access tokens when needed.
 *
 * Account routing (`auth.accountPolicies`, `retry.usageReservePct`) comes from
 * effective settings: `options.settings` when given, else the matching global
 * instance, else a read-only load for `options.cwd`; explicit option values win.
 */
export async function discoverSessionAuthStorage(
	agentDir: string = getAgentDir(),
	options: Omit<AuthDiscoveryOptions, "persistedSettings"> & Omit<EffectiveSettingsScope, "agentDir"> = {},
): Promise<AuthStorage> {
	const { settings, cwd, ...discoveryOptions } = options;
	const effective = await resolveEffectiveSettings({ settings, cwd, agentDir });
	applyUnpausedProviders(effective);
	return discoverAuthStorage(agentDir, {
		...discoveryOptions,
		persistedSettings: readAuthSettings(persistedRoot(effective, agentDir)),
		accountPolicies: discoveryOptions.accountPolicies ?? cfgAuthAccountPolicies.get(effective),
		authStorageOptions: {
			...discoveryOptions.authStorageOptions,
			defaultReservePct:
				discoveryOptions.authStorageOptions?.defaultReservePct ?? cfgRetryUsageReservePct.get(effective),
		},
	});
}

/** Print the first retry of one startup to stderr; the retry is otherwise only in the log file. */
function authBrokerWaitNotice(): (retry: AuthBrokerStartupRetry) => void {
	let shown = false;
	return ({ url, error, budgetMs }) => {
		if (shown) return;
		shown = true;
		process.stderr.write(
			`Waiting for auth broker at ${url} (${error.message}); retrying for up to ${budgetMs / 1000}s...\n`,
		);
	};
}

/**
 * Turn an auth-storage discovery failure raised at CLI startup into a clean,
 * actionable message, or return `null` when the error is unrelated to the
 * broker (so the caller rethrows it unchanged).
 *
 * A configured broker deliberately *replaces* the local credential store —
 * {@link discoverAuthStorage} never silently falls back to local SQLite once
 * `auth.broker.url` is set — so an unreachable broker is fatal. Without this,
 * the underlying `AuthBrokerError` (or missing-token `MissingApiKeyError`)
 * propagates as a raw uncaught exception and the CLI dies with a stack dump
 * instead of recovery guidance (issue #8096).
 */
export async function describeAuthBrokerStartupError(error: unknown): Promise<string | null> {
	if (error instanceof MissingApiKeyError) {
		// resolveAuthBrokerConfig already built an actionable message naming the
		// env var / config key / token-file path to set.
		return error.message;
	}
	if (!(error instanceof AuthBrokerError)) return null;
	const target = error instanceof AuthBrokerStartupError ? ` at ${error.url}` : "";
	return (
		`Auth broker${target} is unreachable (${error.message}). ` +
		"omp is configured to use this broker for credentials and will not fall back to local credentials automatically.\n" +
		"Start the broker with `omp auth-broker serve`, or disable it with " +
		"`omp config reset auth.broker.url` and `omp config reset auth.broker.token` " +
		"(or unset OMP_AUTH_BROKER_URL / OMP_AUTH_BROKER_TOKEN)."
	);
}
