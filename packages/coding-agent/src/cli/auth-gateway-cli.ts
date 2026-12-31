/**
 * `omp auth-gateway` command handlers.
 *
 * Boots a forward-proxy server that lets less-trusted clients (the macOS
 * usage widget, robomp containers, …) make provider API calls without ever
 * seeing the access token. The gateway is itself a broker client and
 * resolves credentials through the configured broker (via the same
 * `OMP_AUTH_BROKER_URL` / `auth.broker.url` precedence used elsewhere), plus
 * the logins this host keeps out of the broker in its local `agent.db`
 * (device-bound providers), exactly as the CLI sees them.
 *
 * Sub-verbs:
 *   - `serve [--bind=…] [--trust-proxy-headers] [--clients=<file>] [--session-memory=<MB>]` — boots the gateway against the configured broker.
 *   - `stdio` — serves the same routes as JSON lines on stdin/stdout with this omp's own credentials
 *     and model roles (`auth-gateway-stdio.ts`).
 *   - `token` / `token --regenerate` — manages the gateway bearer token file.
 *   - `status` — prints the locally-stored gateway token and bind hint.
 */
import * as path from "node:path";
import {
	type Api,
	AuthStorage,
	type CompletionProbe,
	type CompletionProbeInput,
	type CredentialCompletionResult,
	completeSimple,
	type Model,
	type OAuthRequestIdentity,
	oauthAccountKey,
} from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, openAuthCredentialStore, type SnapshotResponse } from "@oh-my-pi/pi-ai/auth-broker";
import {
	type AuthGatewayClient,
	DEFAULT_AUTH_GATEWAY_BIND,
	type ModelResolveOptions,
	parseAuthGatewayClients,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import { type GeneratedProvider, getBundledModels, getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { getConfigRootDir, getProjectDir, logger, VERSION } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { dropRegistrations } from "../config/provider-trial";
import { cfgAuthGatewayExtensions, cfgDisabledProviders, cfgModelProviderOrder } from "../config/model-settings";
import { resolveExplicitModelRole, resolveProviderModelReference, resolveRoleChain } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { installDaemonProviderSlotBroker } from "../daemon/modules/provider-slots";
import { loadCliExtensionProviders } from "../sdk";
import {
	type AuthBrokerClientConfig,
	applyUnpausedProviders,
	loadEffectiveAuthAccountPolicyConfig,
	resolveAuthBrokerConfig,
	resolveEffectiveSettings,
} from "../session/auth-broker-config";
import { loadBrokerExtensionProviders } from "./auth-broker-cli";
import { GATEWAY_MODEL_KINDS, runAuthGatewayStdio } from "./auth-gateway-stdio";
import { type AuthServiceExtensionFlags, authServiceExtensionDiscovery } from "./auth-service-extensions";
import { untilShutdownSignal } from "./shutdown-signal";
import { ensureTokenFile, printTokenFile, readTokenFile } from "./token-file";

export type AuthGatewayAction = "serve" | "stdio" | "token" | "status" | "check";

export interface AuthGatewayCommandArgs {
	action: AuthGatewayAction;
	/** `serve` and `check` also take the extension flags. */
	flags: AuthServiceExtensionFlags & {
		json?: boolean;
		bind?: string;
		regenerate?: boolean;
		trustProxyHeaders?: boolean;
		/** Megabytes of memory for conversations `serve` keeps between turns. */
		sessionMemory?: number;
		/**
		 * Disable bearer-token auth on inbound requests. Useful when the gateway
		 * is bound to loopback (the default `127.0.0.1:4000`) and you don't want
		 * to wire token-paste plumbing into every local client.
		 */
		noAuth?: boolean;
		/**
		 * Strict mode for `check` — additionally exercise every credential
		 * against its provider's chat-completion endpoint. The usage probe (run
		 * unconditionally) can pass while the chat endpoint still 401s the same
		 * bearer, so strict mode is the definitive "is this credential
		 * actually usable" signal. Slower and consumes a tiny amount of quota.
		 */
		strict?: boolean;
		/**
		 * `serve`: JSON file of scoped client tokens, each limited to its own
		 * models and broker OAuth accounts. Re-read while serving.
		 */
		clients?: string;
	};
}

const ACTIONS: readonly AuthGatewayAction[] = ["serve", "stdio", "token", "status", "check"];

function getTokenFilePath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.token");
}

function createBrokerClient(brokerConfig: AuthBrokerClientConfig): AuthBrokerClient {
	return new AuthBrokerClient({ url: brokerConfig.url, token: brokerConfig.token });
}

async function fetchBrokerSnapshot(client: AuthBrokerClient): Promise<SnapshotResponse> {
	const result = await client.fetchSnapshot();
	if (result.status !== 200) throw new Error("Auth broker returned no initial snapshot");
	return result.snapshot;
}

/**
 * The {@link AuthStorage} the CLI opens for `brokerConfig` ({@link openAuthCredentialStore}: the broker store wrapped
 * in a hybrid that keeps device-bound logins, which the broker will not serve, in the local `agent.db`), with the
 * effective settings it was configured from. Broker providers refresh and report usage through the broker; local ones
 * are refreshed here and report usage from their local blocks. Credentials are not loaded yet: the caller reloads them.
 */
async function openGatewayAuthStorage(
	brokerConfig: AuthBrokerClientConfig,
): Promise<{ storage: AuthStorage; settings: Settings }> {
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	const { accountPolicies, defaultReservePct } = await loadEffectiveAuthAccountPolicyConfig({ settings });
	const { store, sourceLabel } = await openAuthCredentialStore({ brokerConfig });
	const storage = new AuthStorage(store, { sourceLabel, accountPolicies, defaultReservePct });
	return { storage, settings };
}

/**
 * How often a long-lived `serve` rebuilds its catalog from the registry so
 * models discovered after boot become routable without a restart. `refresh()`
 * reuses the `models.db` cache and only hits the network when a provider's
 * cached row is stale, so a short interval stays cheap.
 */
const CATALOG_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How often a long-lived `serve` polls the credential store for changes made
 * by another process (a `login`/`logout` on the host). Kept below the broker
 * store's background idle window so the poll's activity ping keeps the
 * snapshot stream warm and new generations arrive promptly. When the poll
 * reports a change, the served catalog is rebuilt so a newly-credentialed
 * provider becomes routable and a removed one stops being advertised.
 */
const CREDENTIAL_SYNC_INTERVAL_MS = 10 * 1000;

/**
 * How often `serve --clients` re-reads its clients file. Its own timer rather
 * than the credential sync's: a slow or failing broker poll must never delay
 * revoking a client.
 */
const CLIENTS_RELOAD_INTERVAL_MS = 10 * 1000;

/**
 * Re-read a `--clients` file and apply it when its text changed. A file that
 * cannot be read or parsed, or that the gateway rejects, revokes every client
 * token until it is fixed: keeping the previous table would keep serving a
 * client the operator just removed. Polls never overlap, so a slow read cannot
 * apply an older file over a newer one. `appliedText` is the file text the
 * gateway started with.
 */
export function createAuthGatewayClientsReloader(
	filePath: string,
	appliedText: string,
	setClients: (clients: readonly AuthGatewayClient[]) => void,
): () => Promise<void> {
	let applied: string | undefined = appliedText;
	let inFlight: Promise<void> | undefined;
	const reload = async (): Promise<void> => {
		try {
			const text = await Bun.file(filePath).text();
			if (text === applied) return;
			setClients(parseAuthGatewayClients(text));
			applied = text;
			logger.info("auth-gateway clients reloaded", { path: filePath });
		} catch (error) {
			if (applied === undefined) return;
			applied = undefined;
			setClients([]);
			logger.error("auth-gateway clients file rejected; refusing every client token until it is fixed", {
				path: filePath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	return () => {
		inFlight ??= reload().finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	};
}

/**
 * The registry `serve` routes through. `ignoreLocalModelConfig` keeps the host's `models.yml` out of the
 * picture: client-side provider overrides (baseUrl/apiKey/headers/transport) and custom models must never
 * route a broker-backed gateway or shadow broker credentials.
 */
export function createGatewayModelRegistry(storage: AuthStorage, settings: Settings): ModelRegistry {
	return new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
}

/**
 * Registers the providers of installed extensions (and `--extension` files) as in a session: they are the provider
 * itself, not an override, and their logins live in the broker like any other. The catalog rebuild discovers their
 * models.
 */
export async function loadGatewayExtensionProviders(
	registry: ModelRegistry,
	settings: Settings,
	flags: AuthServiceExtensionFlags,
): Promise<void> {
	const allowDiscovery = cfgAuthGatewayExtensions.get(settings);
	if ((!allowDiscovery || flags.noExtensions) && !flags.extensions?.length) return;
	await loadCliExtensionProviders(registry, settings, getProjectDir(), {
		...authServiceExtensionDiscovery(flags, allowDiscovery),
		discoverModels: false,
	});
}

/** Every registry model of a kind the gateway can route, bundled catalog order within each kind. */
export function gatewayRoutableModels(registry: ModelRegistry): Model<Api>[] {
	const models: Model<Api>[] = [];
	for (const kind of GATEWAY_MODEL_KINDS) models.push(...registry.getAll(kind));
	return models;
}

/**
 * Providers the broker holds a credential for, minus `disabledProviders`. Recomputed on
 * every rebuild so a later login or logout reaches the served catalog.
 */
export function gatewayRoutableProviders(storage: AuthStorage, settings: Settings): Set<string> {
	const disabled = new Set(cfgDisabledProviders.get(settings));
	const providers = new Set<string>();
	for (const entry of storage.credentials.snapshot().credentials) {
		if (!disabled.has(entry.provider)) providers.add(entry.provider);
	}
	return providers;
}

/**
 * Row id and account identity of the logins behind {@link gatewayRoutableProviders}. A rotated token changes neither, so
 * the set changes only when an account comes, goes or replaces another under the same lent key. The identity key alone
 * can be just the email, which several accounts share, so the account key that discovery uses is part of it.
 */
function gatewayAccounts(storage: AuthStorage, settings: Settings): Set<string> {
	const disabled = new Set(cfgDisabledProviders.get(settings));
	const accounts = new Set<string>();
	for (const entry of storage.credentials.snapshot().credentials) {
		if (disabled.has(entry.provider)) continue;
		const accountKey = entry.credential.type === "oauth" ? oauthAccountKey(entry.credential) : undefined;
		accounts.add(`${entry.id} ${entry.identityKey} ${accountKey}`);
	}
	return accounts;
}

/**
 * One catalog rebuild's served models, indexed by the ids clients send. Built by
 * {@link indexModelsByRequestId}, read by {@link resolveGatewayModel} and `/v1/models`.
 */
export interface GatewayModelIndex {
	/**
	 * Every served model, catalog order. One array per rebuild, never mutated:
	 * `resolveProviderModelReference` caches its lookups on the array identity,
	 * and it is the pool role selectors resolve in.
	 */
	readonly models: Model<Api>[];
	/** `provider/id` → model. */
	readonly qualified: ReadonlyMap<string, Model<Api>>;
	/**
	 * Bare `id` → its models grouped into provider-priority tiers, best first.
	 * A tier holds the providers sharing one rank (every provider the priority
	 * order leaves unranked shares the last), sorted by provider id.
	 */
	readonly bare: ReadonlyMap<string, readonly (readonly Model<Api>[])[]>;
}

/**
 * Index the models of credentialed providers by the request ids clients may
 * send: `provider/id` names one model, a bare `id` every served model of that
 * id. Bare ids rank by provider priority (`providerOrder`, the
 * `modelProviderOrder` setting, ahead of the built-in native-before-mirror
 * order), then provider id — never catalog position, which every discovery
 * refresh reshuffles.
 */
export function indexModelsByRequestId(
	models: readonly Model<Api>[],
	providersWithCreds: ReadonlySet<string>,
	providerOrder?: readonly string[],
): GatewayModelIndex {
	const served = models.filter(model => providersWithCreds.has(model.provider));
	const priority = buildModelProviderPriorityRank(providerOrder);
	const rankOf = (model: Model<Api>): number => priority.get(model.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
	const qualified = new Map<string, Model<Api>>();
	const byId = new Map<string, Model<Api>[]>();
	for (const model of served) {
		qualified.set(`${model.provider}/${model.id}`, model);
		const sameId = byId.get(model.id);
		if (sameId) sameId.push(model);
		else byId.set(model.id, [model]);
	}
	const bare = new Map<string, Model<Api>[][]>();
	for (const [id, candidates] of byId) {
		candidates.sort((a, b) => rankOf(a) - rankOf(b) || a.provider.localeCompare(b.provider));
		const tiers: Model<Api>[][] = [];
		let tierRank: number | undefined;
		for (const model of candidates) {
			const rank = rankOf(model);
			if (rank === tierRank) tiers[tiers.length - 1].push(model);
			else tiers.push([model]);
			tierRank = rank;
		}
		bare.set(id, tiers);
	}
	return { models: served, qualified, bare };
}

/**
 * Resolve a client-requested model id: the exact `provider/id`, else the bare
 * `id`'s best candidate — the first priority tier `options.accepts` admits any
 * model from, preferring one on the route's `options.api` within it — else an
 * OpenRouter routing-variant selector the catalog does not list
 * (`openrouter/<id>:floor`, `:nitro`, …), cloned from its base model under the
 * requested id so the suffix reaches OpenRouter — the same selectors `--model`
 * accepts. A refused `provider/id` resolves to nothing.
 *
 * With `settings`, an id that is no served `provider/id` but a role selector
 * (`@smol`, as `--model` accepts) resolves to the first served candidate of the
 * role's chain that `options.accepts` admits, in {@link resolveRoleChain} order:
 * the `modelRoles` value, then `retry.fallbackChains[role]`, else the role's
 * built-in priority list. Roles are read per call; a thinking suffix (on the
 * selector or in the configuration) only sets a level, which the resolved
 * model does not carry — clients send their own effort.
 */
export function resolveGatewayModel(
	id: string,
	index: GatewayModelIndex,
	options?: ModelResolveOptions,
	settings?: Settings,
): Model<Api> | undefined {
	const accepts = options?.accepts ?? (() => true);
	const exact = index.qualified.get(id);
	if (exact) return accepts(exact) ? exact : undefined;
	const role = settings ? resolveExplicitModelRole(id, settings) : undefined;
	if (settings && role) {
		return resolveRoleChain(role, settings, index.models).find(({ model }) => accepts(model))?.model;
	}
	for (const tier of index.bare.get(id) ?? []) {
		const admitted = tier.filter(accepts);
		if (admitted.length > 0) return admitted.find(model => model.api === options?.api) ?? admitted[0];
	}
	const prefix = "openrouter/";
	if (!id.startsWith(prefix)) return undefined;
	const variant = resolveProviderModelReference("openrouter", id.slice(prefix.length), index.models);
	return variant && accepts(variant) ? variant : undefined;
}

/**
 * Serialize catalog rebuilds so `registry.refresh()` passes never overlap,
 * while guaranteeing a forced rebuild requested mid-flight runs a forced pass
 * afterward. Without the follow-up pass a credential change arriving during a
 * weaker cached rebuild would piggyback on it and miss an account-scoped
 * catalog change. Non-forced requests during an in-flight rebuild simply
 * coalesce onto it. Returns `rebuild(force?)`; its promise resolves once the
 * catalog reflects that call's requirement.
 */
export function createSerializedRebuilder(run: (force: boolean) => Promise<void>): (force?: boolean) => Promise<void> {
	let inFlight: Promise<void> | null = null;
	let forcedQueued = false;
	const rebuild = (force = false): Promise<void> => {
		if (inFlight) {
			if (force) forcedQueued = true;
			return inFlight;
		}
		inFlight = (async () => {
			try {
				await run(force);
				while (forcedQueued) {
					forcedQueued = false;
					await run(true);
				}
			} finally {
				inFlight = null;
				forcedQueued = false;
			}
		})();
		return inFlight;
	};
	return rebuild;
}

async function runServe(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const brokerConfig = await resolveAuthBrokerConfig();
	if (!brokerConfig) {
		throw new Error(
			"`omp auth-gateway serve` requires OMP_AUTH_BROKER_URL (or `auth.broker.url`/`auth.broker.token` in config.yml). The gateway is itself a broker client.",
		);
	}
	if (flags.clients !== undefined && flags.noAuth) {
		throw new Error("`--clients` needs bearer auth; drop `--no-auth`.");
	}
	if (flags.sessionMemory !== undefined && flags.sessionMemory < 1) {
		throw new Error("--session-memory takes a positive number of megabytes");
	}
	const bind = flags.bind ?? DEFAULT_AUTH_GATEWAY_BIND;
	const gatewayToken = flags.noAuth ? null : await ensureTokenFile(getTokenFilePath());
	// Read before touching the broker, so a bad file fails the command at once.
	const clientsPath = flags.clients === undefined ? undefined : path.resolve(flags.clients);
	let clientsText: string | undefined;
	let clients: AuthGatewayClient[] | undefined;
	if (clientsPath !== undefined) {
		try {
			clientsText = await Bun.file(clientsPath).text();
			clients = parseAuthGatewayClients(clientsText);
		} catch (error) {
			throw new Error(
				`Cannot load --clients ${clientsPath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const { storage, settings } = await openGatewayAuthStorage(brokerConfig);
	await storage.credentials.reload();

	// Build the model resolver + catalog from the ModelRegistry — the same
	// component the TUI/CLI use — scoped to providers we hold credentials for.
	// `getAll()` is a superset of the bundled catalog (bundled first, then
	// cached + broker-discovered), so the discovery-only models omp itself
	// reaches become routable through the gateway instead of freezing on the
	// compiled snapshot. Format handlers ask `resolveModel` to translate
	// a client-requested `model` field into a pi-ai `Model<Api>` before dispatch;
	// `listModels` powers `/v1/models`. `settings` carries `disabledProviders`, so
	// discovery skips disabled providers too.
	let registry = createGatewayModelRegistry(storage, settings);
	let index = indexModelsByRequestId([], new Set());
	let discoveredAccounts: Set<string> | undefined;
	// Rebuild the served catalog (a `registry.refresh()` pass, then re-index
	// against the current credential set). Credential-triggered rebuilds force
	// `online` discovery: an account added to or removed from an
	// already-authenticated provider (e.g. Codex, whose discovery unions
	// per-account catalogs) leaves that provider's model cache fresh, so the
	// default `online-if-uncached` pass would skip the fetch and miss the change
	// for up to a cache TTL. Periodic rebuilds stay cached.
	const rebuildCatalog = createSerializedRebuilder(async force => {
		// Before the refresh, so a failed one waits for the next change or periodic pass. A periodic pass records nothing:
		// it may reuse cached models, so a login that came or went before it still needs the forced one.
		if (force || !discoveredAccounts) discoveredAccounts = gatewayAccounts(storage, settings);
		await registry.refresh(force ? "online" : "online-if-uncached");
		index = indexModelsByRequestId(
			gatewayRoutableModels(registry),
			gatewayRoutableProviders(storage, settings),
			cfgModelProviderOrder.get(settings),
		);
	});
	try {
		await loadGatewayExtensionProviders(registry, settings, flags);
		await rebuildCatalog();
	} catch (error) {
		// Each extension provider passed its trial, which holds no login. One can still break on the broker's logins, while
		// it registers or on the models cached or listed for them.
		const registrations = Array.from(registry.runtimeProviderSources, ([name, sourceId]) => ({ name, sourceId }));
		if (registrations.length === 0) throw error;
		logger.warn("auth-gateway cannot build its catalog with the extension providers; serving without them", {
			providers: registrations.map(({ name, sourceId }) => `${name} (${sourceId})`),
			error: String(error),
		});
		registry.dispose();
		dropRegistrations(registrations, storage);
		registry = createGatewayModelRegistry(storage, settings);
		await rebuildCatalog();
	}

	const handle = startAuthGateway({
		storage,
		bind,
		bearerTokens: gatewayToken ? [gatewayToken] : [],
		trustProxyHeaders: flags.trustProxyHeaders,
		sessionMemoryMb: flags.sessionMemory,
		version: VERSION,
		// `@role` ids read `modelRoles` / `retry.fallbackChains` from `settings` per request.
		resolveModel: (id, options) => resolveGatewayModel(id, index, options, settings),
		listModels: () => index.qualified.values(),
		excludeProviders: new Set(cfgDisabledProviders.get(settings)),
		clients,
	});
	process.stdout.write(`auth-gateway listening on ${handle.url}\n`);
	if (gatewayToken) {
		process.stdout.write(`bearer token: ${getTokenFilePath()} (chmod 0600)\n`);
	} else {
		process.stdout.write(`auth: disabled (--no-auth) — any client can call this gateway\n`);
	}
	if (clientsPath !== undefined && clients !== undefined) {
		process.stdout.write(
			`client tokens: ${clients.length} from ${clientsPath} (re-read every ${CLIENTS_RELOAD_INTERVAL_MS / 1000}s)\n`,
		);
	}
	process.stdout.write(`upstream broker: ${brokerConfig.url}\n`);

	// `serve` is long-lived: rebuild the catalog periodically so models
	// discovered after boot (for providers we already hold credentials for)
	// become routable without a restart. A failed rebuild keeps serving the
	// previous catalog. `unref()` so the timer never keeps the process alive on
	// its own.
	const catalogRefresh = setInterval(() => {
		void rebuildCatalog().catch(error => {
			logger.warn("auth-gateway catalog refresh failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}, CATALOG_REFRESH_INTERVAL_MS);
	catalogRefresh.unref();

	// Poll the credential store for changes made by another process (host
	// `login`/`logout`). `pollExternalChanges()` reloads the
	// storage's credential view so selection stops 401ing (or stops using a
	// removed credential); the forced rebuild then refetches account-scoped
	// catalogs and updates `/v1/models` and `resolveModel`. `unref()` for the
	// same reason as above.
	const credentialSync = setInterval(() => {
		void (async () => {
			try {
				const changed = await storage.credentials.poll();
				// The poll does not see a login that an extension's credential source lends or withdraws.
				if (changed || !Bun.deepEquals(gatewayAccounts(storage, settings), discoveredAccounts)) {
					await rebuildCatalog(true);
				}
			} catch (error) {
				logger.warn("auth-gateway credential sync failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
	}, CREDENTIAL_SYNC_INTERVAL_MS);
	credentialSync.unref();

	// Re-read the clients file so adding, changing or revoking a client needs
	// no restart. `unref()` for the same reason as above.
	let clientsReload: NodeJS.Timeout | undefined;
	if (clientsPath !== undefined && clientsText !== undefined) {
		const reloadClients = createAuthGatewayClientsReloader(clientsPath, clientsText, handle.setClients);
		clientsReload = setInterval(() => void reloadClients(), CLIENTS_RELOAD_INTERVAL_MS);
		clientsReload.unref();
	}

	const stopped = Promise.withResolvers<void>();
	let shutdownStarted = false;
	const stop = async (signal: NodeJS.Signals): Promise<void> => {
		if (shutdownStarted) return;
		shutdownStarted = true;
		process.stdout.write(`\nReceived ${signal}, shutting down...\n`);
		clearInterval(catalogRefresh);
		clearInterval(credentialSync);
		clearInterval(clientsReload);
		let closeError: unknown;
		try {
			await handle.close();
		} catch (error) {
			closeError = error;
		} finally {
			storage.close();
		}
		if (closeError) {
			stopped.reject(closeError);
		} else {
			stopped.resolve();
		}
	};
	await untilShutdownSignal(signal => void stop(signal), stopped.promise);
}

async function runStatus(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const token = await readTokenFile(getTokenFilePath());
	const brokerConfig = await resolveAuthBrokerConfig();
	const tokenFile = getTokenFilePath();
	if (!brokerConfig) {
		const status = {
			ready: false,
			reason: "not_configured",
			tokenFile,
			tokenPresent: token !== null,
			broker: null,
			brokerConfigured: false,
			brokerAuthenticated: false,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			process.stdout.write(`${chalk.yellow("No broker configured.")} Set OMP_AUTH_BROKER_URL.\n`);
			process.stdout.write(
				`token: ${status.tokenPresent ? chalk.green("present") : chalk.red("missing")} at ${status.tokenFile}\n`,
			);
		}
		process.exitCode = 1;
		return;
	}

	try {
		const snapshot = await fetchBrokerSnapshot(createBrokerClient(brokerConfig));
		const tokenPresent = token !== null;
		const status = {
			ready: tokenPresent,
			reason: tokenPresent ? null : "token_missing",
			tokenFile,
			tokenPresent,
			broker: brokerConfig.url,
			brokerConfigured: true,
			brokerAuthenticated: true,
			credentialCount: snapshot.credentials.length,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			const brokerLine = `upstream broker: ${brokerConfig.url} (${snapshot.credentials.length} credential${
				snapshot.credentials.length === 1 ? "" : "s"
			})`;
			process.stdout.write(`${tokenPresent ? chalk.green("ready") : chalk.yellow("not ready")} ${brokerLine}\n`);
			process.stdout.write(
				`token: ${tokenPresent ? chalk.green("present") : chalk.red("missing")} at ${status.tokenFile}\n`,
			);
			if (!tokenPresent) {
				process.stdout.write(
					"Run `omp auth-gateway token` or `omp auth-gateway serve` to create a bearer token.\n",
				);
			}
		}
		if (!tokenPresent) process.exitCode = 1;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const status = {
			ready: false,
			reason: "broker_unavailable",
			tokenFile,
			tokenPresent: token !== null,
			broker: brokerConfig.url,
			brokerConfigured: true,
			brokerAuthenticated: false,
			error: message,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			process.stdout.write(`${chalk.red("FAILED")} upstream broker: ${brokerConfig.url}: ${message}\n`);
			process.stdout.write(
				`token: ${status.tokenPresent ? chalk.green("present") : chalk.red("missing")} at ${status.tokenFile}\n`,
			);
		}
		process.exitCode = 1;
	}
}

export async function runAuthGatewayCommand(cmd: AuthGatewayCommandArgs): Promise<void> {
	installDaemonProviderSlotBroker();
	switch (cmd.action) {
		case "serve":
			await runServe(cmd.flags);
			return;
		case "stdio":
			await runAuthGatewayStdio();
			return;
		case "token":
			await printTokenFile(getTokenFilePath(), cmd.flags);
			return;
		case "status":
			await runStatus(cmd.flags);
			return;
		case "check":
			await runCheck(cmd.flags);
			return;
		default: {
			const _exhaustive: never = cmd.action;
			throw new Error(`Unknown auth-gateway action: ${String(_exhaustive)}`);
		}
	}
}

/**
 * Provider API types that strict-mode chat probes intentionally skip:
 * - `bedrock-converse-stream` resolves credentials from the AWS env/profile, not the broker bearer.
 * - `google-vertex` uses Application Default Credentials; the broker bearer is not the right key.
 * - `cursor-agent` and `pi-native` (gateway forwarding) have transport quirks
 *   that make a bearer-only "ping" a poor signal.
 */
const STRICT_PROBE_SKIPPED_APIS: ReadonlySet<Api> = new Set<Api>([
	"bedrock-converse-stream",
	"google-vertex",
	"cursor-agent",
]);

/** Max chat models to try per credential before reporting failure. */
const STRICT_PROBE_MAX_CANDIDATES = 4;

/** Per-attempt deadline. Each candidate gets its own slice instead of sharing one budget. */
const STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS = 15_000;

/**
 * Overall per-credential budget passed to {@link AuthStorage.health.check}.
 * Big enough to walk every candidate at the per-attempt cap with a small
 * margin for refresh/network overhead.
 */
const STRICT_PROBE_OVERALL_TIMEOUT_MS = STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS * (STRICT_PROBE_MAX_CANDIDATES + 1);

/** Match upstream errors that mean "this model is gone, try a different one" so we walk the catalog instead of declaring the credential bad. */
const RETRYABLE_MODEL_ERROR_RE =
	/not[_ -]found|invalid[_ -]model|model[_ -]is[_ -]not[_ -]valid|no longer supported|deprecated|404|decommissioned/i;

/**
 * Rank bundled chat models for a provider in probe order: cheapest first, then
 * by id for determinism. Filters out non-bearer-auth APIs (Vertex/Bedrock),
 * pi-native transport (would loop through the gateway), and placeholder /
 * router entries with negative/missing cost.
 */
function pickProbeCandidates(provider: string): Model<Api>[] {
	const bundled = getBundledModels(provider as GeneratedProvider);
	if (bundled.length === 0) return [];
	const candidates = bundled.filter(model => {
		// Only chat models answer a chat-completion ping; judge/image/tts/stt
		// rows would fail the probe regardless of credential health.
		if (modelKind(model) !== "chat") return false;
		if (model.transport === "pi-native") return false;
		if (STRICT_PROBE_SKIPPED_APIS.has(model.api)) return false;
		if (!model.input.includes("text")) return false;
		const totalCost = (model.cost?.input ?? 0) + (model.cost?.output ?? 0);
		if (!Number.isFinite(totalCost) || totalCost < 0) return false;
		if (model.maxTokens !== null && model.maxTokens <= 0) return false;
		return true;
	});
	const price = (model: Model<Api>): number => {
		const { input, output } = getEffectiveTokenCost(model.cost);
		return input + output;
	};
	candidates.sort((a, b) => price(a) - price(b) || a.id.localeCompare(b.id));
	return candidates;
}

/**
 * Compose the apiKey bytes a provider's chat endpoint expects, given a
 * post-refresh probe credential. A key the provider's `getApiKey` hook built
 * is sent as-is; otherwise mirrors `getOAuthApiKey` for the providers that
 * require a structured blob, or returns the raw access token / API key.
 */
function composeProbeApiKey(provider: string, credential: CompletionProbeInput["credential"]): string {
	if (credential.type === "api_key") return credential.apiKey;
	if (credential.apiKey !== undefined) return credential.apiKey;
	// Structured providers expect a JSON credential blob (`{ token, projectId, … }`) rather than the raw token.
	if (authPolicyFor(provider)?.apiKeyFormat !== "structured") return credential.accessToken;
	return JSON.stringify({
		token: credential.accessToken,
		enterpriseUrl: credential.enterpriseUrl,
		projectId: credential.projectId,
		refreshToken: credential.refreshToken,
		expiresAt: credential.expiresAt,
		email: credential.email,
		accountId: credential.accountId,
	});
}

async function probeOneModel(
	model: Model<Api>,
	apiKey: string,
	outerSignal: AbortSignal,
	oauthIdentity?: OAuthRequestIdentity,
): Promise<CredentialCompletionResult> {
	const start = Date.now();
	const attemptTimeoutSignal = AbortSignal.timeout(STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS);
	const attemptSignal = AbortSignal.any([outerSignal, attemptTimeoutSignal]);
	// `systemPrompt` is mandatory for some providers (Codex 400s "Instructions
	// are required" without it). `disableReasoning` is intentionally NOT set:
	// providers like Fireworks reject the "none" effort it maps to, and we'd
	// rather burn 16 reasoning tokens than misdiagnose a healthy credential.
	const response = await completeSimple(
		model,
		{
			systemPrompt: ["Connectivity check. Reply with the single word 'pong'."],
			messages: [{ role: "user", content: "ping", timestamp: start }],
		},
		{
			apiKey,
			oauthIdentity,
			maxTokens: 32,
			signal: attemptSignal,
			oneOff: true,
		},
	);
	const latencyMs = Date.now() - start;
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return {
			ok: false,
			reason: response.errorMessage ?? `chat probe ended with stopReason=${response.stopReason}`,
			modelId: model.id,
			latencyMs,
		};
	}
	return { ok: true, modelId: model.id, latencyMs };
}

/**
 * Build the {@link CompletionProbe} consumed by
 * {@link AuthStorage.health.check} in `--strict` mode. Walks the cheapest
 * candidates per provider, retrying on "model not found / invalid model"
 * errors so a stale catalog entry doesn't masquerade as a bad credential.
 * Stops as soon as one model returns a successful response (the credential
 * authenticated against at least one model in the catalog).
 */
export function createStrictCompletionProbe(): CompletionProbe {
	return async (input: CompletionProbeInput): Promise<CredentialCompletionResult> => {
		const candidates = pickProbeCandidates(input.provider).slice(0, STRICT_PROBE_MAX_CANDIDATES);
		if (candidates.length === 0) {
			return { ok: null, reason: `no bearer-compatible probe model bundled for provider ${input.provider}` };
		}
		const apiKey = composeProbeApiKey(input.provider, input.credential);
		const oauthIdentity = input.credential.type === "oauth" ? { accountId: input.credential.accountId } : undefined;
		let lastFailure: CredentialCompletionResult | undefined;
		for (const model of candidates) {
			if (input.signal.aborted) {
				return {
					ok: false,
					reason: "aborted",
					modelId: model.id,
				};
			}
			const result = await probeOneModel(model, apiKey, input.signal, oauthIdentity);
			if (result.ok === true) return result;
			lastFailure = result;
			if (!RETRYABLE_MODEL_ERROR_RE.test(result.reason ?? "")) {
				// Non-model error (401, 403, 5xx, network) — the credential is the
				// issue, not the catalog. Stop walking.
				return result;
			}
		}
		return (
			lastFailure ?? {
				ok: false,
				reason: `all ${candidates.length} probe models failed for provider ${input.provider}`,
			}
		);
	};
}

function formatCompletionStatus(completion: CredentialCompletionResult | undefined): string {
	if (!completion) return "";
	if (completion.ok === true) return chalk.green(" [chat: ok]");
	if (completion.ok === false) return chalk.red(" [chat: FAIL]");
	return chalk.yellow(" [chat: skip]");
}

/**
 * `omp auth-gateway check` — probe each broker-supplied credential and print
 * per-credential auth health. Use this when the gateway is returning 401s and
 * you need to find which row in a multi-account pool is the bad one. The
 * aggregate `/v1/usage` endpoint silently drops failed credentials, so a
 * dedicated diagnostic is the only way to see which credentials failed.
 *
 * Strict mode (`--strict`) additionally exercises each credential against a
 * cheap chat model from its provider's bundled catalog. This catches the case
 * where the usage endpoint reports 200 but the chat endpoint 401s the same
 * bearer (revoked OAuth scope, mislabeled provider row, etc).
 */
async function runCheck(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const brokerConfig = await resolveAuthBrokerConfig();
	if (!brokerConfig) {
		throw new Error(
			"`omp auth-gateway check` requires OMP_AUTH_BROKER_URL (or `auth.broker.url`/`auth.broker.token` in config.yml). It probes the same credentials the gateway would serve.",
		);
	}

	const { storage, settings } = await openGatewayAuthStorage(brokerConfig);
	try {
		await storage.credentials.reload();
		// The logins and usage hooks of extension providers: the check refreshes and probes their accounts as the
		// gateway would, and leaves an expired login that refreshes only on use unrefreshed unless a bundled chat
		// model can probe it.
		await loadBrokerExtensionProviders(settings, flags, storage);
		const results = await storage.health.check({
			excludeProviders: new Set(cfgDisabledProviders.get(settings)),
			...(flags.strict
				? {
						completionProbe: createStrictCompletionProbe(),
						canProbe: provider => pickProbeCandidates(provider).length > 0,
						completionTimeoutMs: STRICT_PROBE_OVERALL_TIMEOUT_MS,
					}
				: {}),
		});

		if (flags.json) {
			process.stdout.write(
				`${JSON.stringify({ broker: brokerConfig.url, strict: flags.strict === true, credentials: results }, null, 2)}\n`,
			);
		} else {
			const grouped = new Map<string, typeof results>();
			for (const row of results) {
				const list = grouped.get(row.provider) ?? [];
				list.push(row);
				grouped.set(row.provider, list);
			}
			const providers = [...grouped.keys()].sort();
			process.stdout.write(`broker: ${brokerConfig.url}${flags.strict ? chalk.dim(" [strict]") : ""}\n`);
			for (const provider of providers) {
				const rows = grouped.get(provider) ?? [];
				process.stdout.write(`\n${chalk.bold(provider)} (${rows.length})\n`);
				for (const row of rows) {
					const status =
						row.ok === true
							? chalk.green("ok      ")
							: row.ok === false
								? chalk.red("FAIL    ")
								: chalk.yellow("unknown ");
					const base =
						row.email ?? row.accountId ?? (row.type === "api_key" ? "(api key)" : "(no identity on credential)");
					// Two subscriptions (orgs) can share one email — without the org a
					// failed row can't say which subscription needs re-login.
					const org = row.orgName ?? row.orgId;
					const identity = org && org !== base ? `${base} (${org})` : base;
					const remote = row.remoteRefresh ? chalk.dim(" [remote-refresh]") : "";
					const reasonParts: string[] = [];
					if (row.reason) reasonParts.push(row.reason);
					if (row.completion?.reason) reasonParts.push(`chat: ${row.completion.reason}`);
					const reason = reasonParts.length > 0 ? chalk.dim(` — ${reasonParts.join("; ")}`) : "";
					const chat = formatCompletionStatus(row.completion);
					process.stdout.write(
						`  ${status}${chat} id=${row.id.toString().padStart(3)} ${row.type.padEnd(7)} ${identity}${remote}${reason}\n`,
					);
				}
			}
			const failed = results.filter(row => row.ok === false).length;
			const unverifiable = results.filter(row => row.ok === null).length;
			const passing = results.filter(row => row.ok === true).length;
			const chatFailed = flags.strict ? results.filter(row => row.completion?.ok === false).length : 0;
			const summaryParts = [
				chalk.green(`${passing} ok`),
				chalk.red(`${failed} failed`),
				chalk.yellow(`${unverifiable} unverifiable`),
			];
			if (flags.strict) summaryParts.push(chalk.red(`${chatFailed} chat-failed`));
			summaryParts.push(`${results.length} total`);
			process.stdout.write(`\n${summaryParts.join(", ")}\n`);
			if (failed > 0 || chatFailed > 0) process.exitCode = 1;
		}
	} finally {
		storage.close();
	}
}

export { ACTIONS as AUTH_GATEWAY_ACTIONS };
