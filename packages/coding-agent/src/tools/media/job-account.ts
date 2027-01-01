/** The provider account a media job belongs to: polling or cancelling with another one finds no job. */
import { type ApiKeyResolver, refreshReasonFor } from "@oh-my-pi/pi-ai";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { ModelRegistry } from "../../config/model-registry";
import { invalidateCommandConfig, isCommandConfigValue, resolveConfigValue } from "../../config/resolve-config-value";
import type { AuthStorage } from "../../session/auth-storage";
import { ToolError } from "../tool-errors";

/**
 * A stored login by its row id, which always names the same account, or a key that has no row: of `--api-key`, the
 * configuration or the environment, or the placeholder for none. `command`: the configured command printed it.
 */
export type JobAccount = { credentialId: number } | { apiKey: string; command?: boolean };

const JOBS_MAX = 256;
const owners = new WeakMap<AuthStorage, LRUCache<string, JobAccount>>();

/** The accounts that started this process's jobs, by public job id. */
export function jobAccounts(storage: AuthStorage): LRUCache<string, JobAccount> {
	let jobs = owners.get(storage);
	if (!jobs) owners.set(storage, (jobs = new LRUCache({ max: JOBS_MAX })));
	return jobs;
}

/** Wraps `resolver` to remember the account of its last key, which is the one that served a request that succeeded. */
export function trackAccount(
	registry: ModelRegistry,
	provider: string,
	resolver: ApiKeyResolver,
): { key: ApiKeyResolver; account: JobAccount | undefined } {
	const tracked: { key: ApiKeyResolver; account: JobAccount | undefined } = {
		account: undefined,
		key: async request => {
			const resolved = await resolver(request);
			const { apiKey, credentialId } = typeof resolved === "object" ? resolved : { apiKey: resolved };
			if (credentialId !== undefined) tracked.account = { credentialId };
			else if (apiKey === undefined) tracked.account = undefined;
			else {
				// Of the keys without a row only `--api-key` comes before a configured command.
				const command =
					registry.hasCommandBackedApiKey(provider) &&
					registry.authStorage.keys.source(provider)?.kind !== "runtime";
				tracked.account = { apiKey, command };
			}
			return resolved;
		},
	};
	return tracked;
}

/**
 * Resolves the key of `account` alone, whatever other credentials the provider has by now: renews it after an error,
 * and never ranks, blocks or switches accounts. No key at first: the login is gone.
 */
export function accountResolver(registry: ModelRegistry, provider: string, account: JobAccount): ApiKeyResolver {
	const { credentials, oauth } = registry.authStorage;
	let accessToken: string | undefined;
	return async ({ error, lastChance, signal }) => {
		if (lastChance) return undefined;
		const forceRefresh = error !== undefined;
		if ("apiKey" in account) {
			if (forceRefresh && account.command) {
				account.apiKey = (await registry.getConfiguredApiKey(provider, { rerun: true })) ?? account.apiKey;
			}
			return account.apiKey;
		}
		const { credentialId } = account;
		const credential = credentials.list(provider).find(({ id }) => id === credentialId)?.credential;
		if (credential?.type === "api_key") {
			if (forceRefresh && isCommandConfigValue(credential.key)) invalidateCommandConfig(credential.key);
			return resolveConfigValue(credential.key);
		}
		const access =
			credential &&
			(await oauth.accessById(provider, credentialId, {
				signal,
				ignoreOverrides: true,
				...(forceRefresh && {
					forceRefresh,
					refreshReason: refreshReasonFor(error),
					rejectedAccessToken: accessToken,
				}),
			}));
		if (!access) return undefined;
		if (!access.ok) throw new ToolError(access.error);
		accessToken = access.accessToken;
		return access.apiKey;
	};
}
