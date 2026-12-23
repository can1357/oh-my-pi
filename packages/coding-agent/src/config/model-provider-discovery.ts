import type { OAuthAccess } from "@oh-my-pi/pi-ai";
import { refreshesOnUseOnly } from "@oh-my-pi/pi-ai/oauth";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import type { ModelResolutionSource } from "@oh-my-pi/pi-catalog/model-manager";
import { MODELS_DEV_CATALOG_PROVIDER_IDS, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelAccountAccess, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import type { AuthStorage, OAuthCredential } from "../session/auth-storage";

/**
 * Built-in providers whose discovery requires provider-specific credentials
 * or account expansion and therefore cannot use the standard descriptor path.
 */
export const SPECIAL_MODEL_MANAGER_PROVIDER_IDS: readonly string[] = ["kiro", "openai-codex"];

const STARTUP_MODEL_CACHE_PROVIDER_IDS_RECORD: Record<string, true> = Object.create(null);
for (const providerId of [
	...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId),
	...SPECIAL_MODEL_MANAGER_PROVIDER_IDS,
	...MODELS_DEV_CATALOG_PROVIDER_IDS,
]) {
	STARTUP_MODEL_CACHE_PROVIDER_IDS_RECORD[providerId] = true;
}

export const STARTUP_MODEL_CACHE_PROVIDER_IDS: readonly string[] = Object.keys(STARTUP_MODEL_CACHE_PROVIDER_IDS_RECORD);

// Keyless-mode markers: each api-key login's KDL `empty-fallback` (e.g.
// `lm-studio-local`), stored on an empty paste and never sent as a bearer.
const LOCAL_PROVIDER_PLACEHOLDERS = new Set<string>(
	authProviders().flatMap(entry =>
		entry.login?.kind === "api-key" && entry.login.emptyFallback ? [entry.login.emptyFallback] : [],
	),
);

/**
 * Hard bound for extension-provided fetchDynamicModels to prevent indefinite hangs
 * during runtime provider discovery. Uses a cancellable manual timer (not AbortSignal.timeout)
 * so a successful fast path does not leave an armed timeout signal for concurrent GC.
 */
export const RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS = 15_000;
export const kNoAuth = "N/A";

export function isAuthenticated(apiKey: string | undefined | null): apiKey is string {
	return Boolean(apiKey) && apiKey !== kNoAuth;
}

export function isDiscoveryBearerApiKey(apiKey: string | undefined | null): apiKey is string {
	return isAuthenticated(apiKey) && !LOCAL_PROVIDER_PLACEHOLDERS.has(apiKey);
}

/**
 * Wraps a model-discovery operation with a hard timeout and aborts an
 * `AbortSignal` passed to `run` when the budget expires. Uses a cancellable
 * manual timer (not `AbortSignal.timeout`) so that a fast successful path does
 * not leave an armed timeout signal for concurrent GC.
 */
export async function withModelDiscoveryTimeout<T>(
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const { promise: timeoutPromise, reject: timeoutReject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const error = new Error(`model discovery timed out after ${timeoutMs}ms`);
		controller.abort(error);
		timeoutReject(error);
	}, timeoutMs);
	try {
		const runPromise = Promise.resolve().then(() => run(controller.signal));
		// Prevent an unhandled rejection if the aborted run settles after timeout.
		runPromise.catch(() => {});
		return await Promise.race([runPromise, timeoutPromise]);
	} finally {
		clearTimeout(timer);
	}
}

export interface BuiltInDiscoveryResult {
	models: Model<Api>[];
	authoritativeProviders: Set<string>;
	/** Providers whose successful endpoint refresh replaces their prior dynamic discovery slice. */
	replaceRuntimeProviders: Set<string>;
}

export type ProviderDiscoveryStatus = "idle" | "ok" | "empty" | "cached" | "unavailable" | "unauthenticated";

export interface ProviderDiscoveryState {
	provider: string;
	status: ProviderDiscoveryStatus;
	optional: boolean;
	stale: boolean;
	fetchedAt?: number;
	source?: ModelResolutionSource;
	models: string[];
	error?: string;
}

export function getOAuthCredentialsForProvider(authStorage: AuthStorage, provider: string): OAuthCredential[] {
	const providerEntry = authStorage.credentials.all()[provider];
	if (!providerEntry) {
		return [];
	}
	const entries = Array.isArray(providerEntry) ? providerEntry : [providerEntry];
	return entries.filter((entry): entry is OAuthCredential => entry.type === "oauth");
}

/** One account resolved for discovery; `apiKey` is the key the provider's transport sends for it. */
export type OAuthDiscoveryAccount = OAuthAccess & { apiKey: string };

/**
 * Resolve every stored OAuth account of an account-scoped discovery provider
 * (Codex `/models`, Kiro
 * `ListAvailableModels`), refreshing each credential exactly once. Discovery
 * must fetch per account and union the results; resolving a single access
 * token hid models available only through a sibling account (#6265, #14924).
 *
 * `resolvedKey` is the access token or encoded key the discovery preflight
 * resolved; it is appended when it belongs to no stored account (runtime or
 * env credential).
 *
 * Returns `null` when any stored account fails to resolve (e.g. a transient
 * refresh failure): these managers are authoritative, so unioning only the
 * accounts that resolved would cache a partial catalog and hide the failed
 * account's models for the cache TTL. Aborting keeps the previous/bundled
 * catalog instead. An idle account of a login that refreshes only on use is left
 * out, so the catalog holds only what the live accounts list;
 * {@link tagIdleAccounts} keeps it selectable for those models.
 */
export async function resolveOAuthDiscoveryAccounts(
	authStorage: AuthStorage,
	provider: string,
	resolvedKey: string,
): Promise<OAuthDiscoveryAccount[] | null> {
	const accesses = await authStorage.oauth.accessAll(provider, { background: true });
	const accounts: OAuthDiscoveryAccount[] = [];
	for (const access of accesses) {
		if (access.ok) accounts.push(access);
		else if (!refreshesOnUseOnly(provider)) return null;
	}
	if (accounts.length === 0 && accesses.length > 0) return null;
	if (!accounts.some(account => account.accessToken === resolvedKey || account.apiKey === resolvedKey)) {
		const matchingCredential = getOAuthCredentialsForProvider(authStorage, provider).find(
			credential => credential.access === resolvedKey,
		);
		accounts.push({
			accessToken: resolvedKey,
			apiKey: resolvedKey,
			accountId: matchingCredential?.accountId,
			email: matchingCredential?.email,
			projectId: matchingCredential?.projectId,
		});
	}
	return accounts;
}

/**
 * Tag the `idle` accounts that discovery left out on every account-tagged
 * model. Credential selection prefers the tagged accounts, so without it a
 * request would pass over an idle account, even a pinned one. An account that
 * an earlier listing (`previous`) did ask keeps its answer for the models known
 * then; for any other model it is `unasked`.
 */
export function tagIdleAccounts(
	models: readonly ModelSpec<Api>[],
	idle: Iterable<string>,
	previous: ReadonlyMap<string, Pick<Model, "accountAccess">>,
): ModelSpec<Api>[] {
	const missing = new Set(idle);
	// One listed before its token expired was asked.
	for (const model of models) {
		for (const key in model.accountAccess) missing.delete(key);
	}
	if (missing.size === 0) return [...models];
	const asked = new Set<string>();
	for (const { accountAccess } of previous.values()) {
		for (const key in accountAccess) if (!accountAccess[key]!.unasked) asked.add(key);
	}
	return models.map(model => {
		if (!model.accountAccess) return model;
		const accountAccess: Record<string, ModelAccountAccess> = { ...model.accountAccess };
		const known = previous.get(model.id);
		for (const key of missing) {
			const access = known && asked.has(key) ? known.accountAccess?.[key] : { unasked: true as const };
			if (access) accountAccess[key] = access;
		}
		return { ...model, accountAccess };
	});
}
