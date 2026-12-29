import { logger, once } from "@oh-my-pi/pi-utils";
import { buildModel } from "../build";
import { apiRouteFor } from "../compat/behavior";
import { providerEntry, seedModels } from "../compat/providers";
import { collapseVariantId } from "../compat/taxonomy";
import { type CodexModelDiscoveryResult, fetchCodexModels } from "../discovery/codex";
import type { DevinModelDiscoveryOptions } from "../discovery/devin";
import { fetchKiroModels } from "../discovery/kiro";
import { fetchPiNativeModels, type PiNativeModelDiscoveryOptions } from "../discovery/pi-native";
import { fetchSubqModels } from "../discovery/subq";
import { normalizeSubqBaseUrl, subqSystemOneBaseUrl } from "../wire/subq";
import { decodeKiroCredential } from "../wire/kiro";
import { fetchTypeSafeModels, TYPESAFE_DEFAULT_BASE_URL } from "../discovery/typesafe";
import { buildGitLabDuoWorkflowFallbackModel, fetchGitLabDuoWorkflowModels } from "../discovery/gitlab-duo-workflow";
import type { Effort } from "../effort";
import type { ModelManagerOptions } from "../model-manager";
import type { ModelManagerConfig } from "./descriptor-types";
import { getBundledModel, getBundledModels } from "../models";
import { type Api, type FetchImpl, type Model, modelKind, type ModelSpec } from "../types";
import { DEVIN_DEFAULT_BASE_URL } from "../wire/devin";
import { unionAccountCatalogs } from "./account-access";
import { toModelSpec } from "./bundled-references";
import { resolveModelCacheProviderId } from "./cache-provider-id";

// ---------------------------------------------------------------------------
// OpenAI Codex
// ---------------------------------------------------------------------------

/** One Codex OAuth account to fetch a catalog for. */
export interface OpenAICodexAccount {
	/** OAuth access token used for `Authorization: Bearer ...`. */
	accessToken: string;
	/** ChatGPT account id sent as the `chatgpt-account-id` header. */
	accountId?: string;
}

export interface OpenAICodexModelManagerConfig {
	/**
	 * Resolves every configured Codex OAuth account at discovery time. Codex
	 * discovery is account-scoped — a model can be available to one account and
	 * absent from another — so each account's `/models` endpoint is fetched
	 * independently and the results unioned by id. Without this, discovery would
	 * surface only the account it happened to resolve and, being authoritative,
	 * prune every model the other accounts expose (#6265).
	 *
	 * Returns `null` to abort discovery entirely (e.g. an account's credential
	 * failed to refresh): a partial account set would be cached as the complete
	 * authoritative catalog and hide the missing account's models, so the caller
	 * keeps the previous/bundled catalog instead.
	 */
	resolveAccounts?: () => Promise<readonly OpenAICodexAccount[] | null>;
	/**
	 * Codex backend base URL (e.g. a Codex-compatible gateway from `models.yml`).
	 * Defaults to the official ChatGPT backend. Also scopes the discovery cache,
	 * so a gateway roster never serves the official endpoint and vice versa.
	 */
	baseUrl?: string;
	clientVersion?: string;
	fetch?: FetchImpl;
}

export function openaiCodexModelManagerOptions(
	config: OpenAICodexModelManagerConfig = {},
): ModelManagerOptions<"openai-codex-responses"> {
	const { resolveAccounts, baseUrl, clientVersion, fetch } = config;
	return {
		providerId: "openai-codex",
		cacheProviderId: resolveModelCacheProviderId("openai-codex", { baseUrl }),
		dynamicModelsAuthoritative: providerEntry("openai-codex")?.dynamicModelsAuthoritative === true,
		keepStaticNames: providerEntry("openai-codex")?.keepBundledNames === true,
		...(resolveAccounts
			? {
					fetchDynamicModels: async signal => {
						if (signal?.aborted) return null;
						const accounts = await resolveAccounts();
						if (!accounts || accounts.length === 0 || signal?.aborted) return null;
						const results = await Promise.all(
							accounts.map(async account => ({
								accountId: account.accountId,
								result: await fetchCodexModels({
									accessToken: account.accessToken,
									accountId: account.accountId,
									baseUrl,
									clientVersion,
									signal,
									fetchFn: fetch,
								}),
							})),
						);
						return unionCodexModels(results);
					},
				}
			: undefined),
	};
}

/**
 * Merge complete per-account Codex catalogs into one authoritative list via
 * {@link unionAccountCatalogs}.
 *
 * Returns `null` when any account's fetch failed transiently, so a partial list
 * cannot replace the previous or bundled authoritative catalog. A definitive
 * account denial (401/403 auth or 402 payment) contributes nothing and is skipped
 * instead: it would otherwise veto every sibling account's models until the
 * account recovers. If no account produced a catalog, discovery aborts.
 */
function unionCodexModels(
	results: readonly { accountId: string | undefined; result: CodexModelDiscoveryResult | null }[],
): ModelSpec<"openai-codex-responses">[] | null {
	const catalogs: ModelSpec<"openai-codex-responses">[][] = [];
	for (const { accountId, result } of results) {
		if (!result) return null;
		if (result.rejectedStatus !== undefined) {
			logger.warn("Codex model discovery skipped an account denied by the backend", {
				accountId,
				status: result.rejectedStatus,
			});
			continue;
		}
		catalogs.push(result.models);
	}
	return catalogs.length > 0 ? unionAccountCatalogs(catalogs) : null;
}

// ---------------------------------------------------------------------------
// Auth gateway (pi-native transport)
// ---------------------------------------------------------------------------

/** A provider whose traffic rides `transport: "pi-native"` through an auth gateway. */
export interface PiNativeModelManagerConfig extends PiNativeModelDiscoveryOptions {
	/** Namespace from {@link resolvePiNativeModelCacheProviderId}. */
	cacheProviderId: string;
}

/**
 * Model manager that takes a pi-native provider's roster from its gateway
 * (`GET /v1/pi/models`). Authoritative: the gateway lists exactly what it can
 * route for the provider, so bundled models it does not serve are pruned and
 * models it discovered at runtime appear.
 */
export function piNativeModelManagerOptions(config: PiNativeModelManagerConfig): ModelManagerOptions<Api> {
	const { cacheProviderId, ...discovery } = config;
	return {
		providerId: config.providerId,
		cacheProviderId,
		dynamicModelsAuthoritative: true,
		fetchDynamicModels: () => fetchPiNativeModels(discovery),
	};
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

export interface CursorModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
	clientVersion?: string;
}

export function cursorModelManagerOptions(config: CursorModelManagerConfig = {}): ModelManagerOptions<"cursor-agent"> {
	const { apiKey, baseUrl, clientVersion } = config;
	return {
		providerId: "cursor",
		dynamicModelsAuthoritative: true,
		cacheProviderId: resolveModelCacheProviderId("cursor", { apiKey, baseUrl }),
		...(apiKey
			? {
					fetchDynamicModels: async () => {
						const { fetchCursorUsableModels } = await cursorDiscovery();
						return fetchCursorUsableModels({ apiKey, baseUrl, clientVersion });
					},
				}
			: undefined),
	};
}

const cursorDiscovery = once(() => import("../discovery/cursor"));

// ---------------------------------------------------------------------------
// GitLab Duo Chat
// ---------------------------------------------------------------------------

const GITLAB_DUO_ANTHROPIC_BASE_URL = "https://cloud.gitlab.com/ai/v1/proxy/anthropic/";
const GITLAB_DUO_OPENAI_BASE_URL = "https://cloud.gitlab.com/ai/v1/proxy/openai/v1";

export type GitLabDuoModelIdentity = {
	upstreamModelId: string;
	referenceProvider: "anthropic" | "openai";
	referenceModelId: string;
};

/**
 * Duo's public aliases are deployment identity, not model metadata. The
 * reference ids select bundled first-party rows; capabilities, prices, and
 * limits are copied from those rows rather than repeated here.
 */
const GITLAB_DUO_MODEL_IDENTITIES: Readonly<Record<string, GitLabDuoModelIdentity>> = {
	"duo-chat-opus-4-6": {
		upstreamModelId: "claude-opus-4-6",
		referenceProvider: "anthropic",
		referenceModelId: "claude-opus-4-6",
	},
	"duo-chat-sonnet-4-6": {
		upstreamModelId: "claude-sonnet-4-6",
		referenceProvider: "anthropic",
		referenceModelId: "claude-sonnet-4-6",
	},
	"duo-chat-opus-4-5": {
		upstreamModelId: "claude-opus-4-5-20251101",
		referenceProvider: "anthropic",
		referenceModelId: "claude-opus-4-5-20251101",
	},
	"duo-chat-sonnet-4-5": {
		upstreamModelId: "claude-sonnet-4-5-20250929",
		referenceProvider: "anthropic",
		referenceModelId: "claude-sonnet-4-5-20250929",
	},
	"duo-chat-haiku-4-5": {
		upstreamModelId: "claude-haiku-4-5-20251001",
		referenceProvider: "anthropic",
		referenceModelId: "claude-haiku-4-5-20251001",
	},
	"duo-chat-gpt-5-1": {
		upstreamModelId: "gpt-5.1-2025-11-13",
		referenceProvider: "openai",
		referenceModelId: "gpt-5.1",
	},
	"duo-chat-gpt-5-2": {
		upstreamModelId: "gpt-5.2-2025-12-11",
		referenceProvider: "openai",
		referenceModelId: "gpt-5.2",
	},
	"duo-chat-gpt-5-mini": {
		upstreamModelId: "gpt-5-mini-2025-08-07",
		referenceProvider: "openai",
		referenceModelId: "gpt-5-mini",
	},
	"duo-chat-gpt-5-codex": {
		upstreamModelId: "gpt-5-codex",
		referenceProvider: "openai",
		referenceModelId: "gpt-5-codex",
	},
	"duo-chat-gpt-5-2-codex": {
		upstreamModelId: "gpt-5.2-codex",
		referenceProvider: "openai",
		referenceModelId: "gpt-5.2-codex",
	},
};

export function resolveGitLabDuoModelIdentity(modelId: string): GitLabDuoModelIdentity | undefined {
	const direct = GITLAB_DUO_MODEL_IDENTITIES[modelId];
	if (direct) return direct;
	for (const alias in GITLAB_DUO_MODEL_IDENTITIES) {
		const identity = GITLAB_DUO_MODEL_IDENTITIES[alias];
		if (identity?.upstreamModelId === modelId) return identity;
	}
	return undefined;
}

function gitLabDuoDisplayName(alias: string): string {
	const parts = alias.slice("duo-chat-".length).split("-");
	const family = parts.shift();
	if (!family) return alias;
	const numeric: string[] = [];
	while (parts[0] !== undefined && /^\d+$/.test(parts[0])) {
		const part = parts.shift();
		if (part !== undefined) numeric.push(part);
	}
	const familyName = family === "gpt" ? "GPT" : `${family[0]?.toUpperCase() ?? ""}${family.slice(1)}`;
	const version = numeric.length > 0 ? `${family === "gpt" ? "-" : " "}${numeric.join(".")}` : "";
	const suffix = parts.map(part => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`).join(" ");
	return `Duo Chat ${familyName}${version}${suffix ? ` ${suffix}` : ""}`;
}

export function getGitLabDuoModels(): Model<Api>[] {
	const models: Model<Api>[] = [];
	for (const alias in GITLAB_DUO_MODEL_IDENTITIES) {
		const identity = GITLAB_DUO_MODEL_IDENTITIES[alias];
		if (!identity) continue;
		const reference = getBundledModel(identity.referenceProvider, identity.referenceModelId);
		if (!reference) {
			throw new Error(
				`Missing bundled ${identity.referenceProvider}/${identity.referenceModelId} reference for ${alias}`,
			);
		}
		const route = apiRouteFor("gitlab-duo", alias)?.api;
		if (route !== "anthropic-messages" && route !== "openai-completions" && route !== "openai-responses") {
			throw new Error(`Missing GitLab Duo API route for ${alias}`);
		}
		models.push(
			buildModel({
				...toModelSpec(reference),
				id: alias,
				name: gitLabDuoDisplayName(alias),
				api: route,
				provider: "gitlab-duo",
				baseUrl: route === "anthropic-messages" ? GITLAB_DUO_ANTHROPIC_BASE_URL : GITLAB_DUO_OPENAI_BASE_URL,
			}),
		);
	}
	return models;
}

// ---------------------------------------------------------------------------
// GitLab Duo Workflow
// ---------------------------------------------------------------------------

export interface GitLabDuoWorkflowModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
	fetch?: FetchImpl;
	namespaceId?: string;
	projectId?: string;
	cwd?: string;
}

export function gitLabDuoWorkflowModelManagerOptions(
	config: GitLabDuoWorkflowModelManagerConfig = {},
): ModelManagerOptions<"gitlab-duo-agent"> {
	const apiKey = config.apiKey;
	return {
		providerId: "gitlab-duo-agent",
		// GitLab Duo discovery is credential- and namespace-specific
		// (`aiChatAvailableModels(rootNamespaceId:)` also surfaces namespace-pinned
		// models), so the default provider-id cache namespace would let a second
		// account/namespace load the first one's authoritative model list at startup
		// and skip refetching. Partition the cache by a non-reversible fingerprint of
		// the exact inputs `fetchGitLabDuoWorkflowModels` resolves the namespace from
		// (credential + base URL + namespace/project config + the same env vars + the
		// effective workspace cwd whose git remote drives auto-discovery). Built-in
		// discovery only passes apiKey/baseUrl/fetch, so the cwd/env terms — not the
		// empty config fields — are what actually separate workspace A from B here.
		// Falls back to the bare provider id when no credential is present.
		...(apiKey ? { cacheProviderId: gitLabDuoWorkflowModelCacheProviderId(apiKey, config) } : undefined),
		dynamicModelsAuthoritative: true,
		staticModels: [buildGitLabDuoWorkflowFallbackModel(config.baseUrl)],
		...(apiKey
			? {
					fetchDynamicModels: async () =>
						fetchGitLabDuoWorkflowModels({
							apiKey,
							baseUrl: config.baseUrl,
							fetch: config.fetch,
							namespaceId: config.namespaceId,
							projectId: config.projectId,
							cwd: config.cwd,
						}),
				}
			: undefined),
	};
}

function gitLabDuoWorkflowModelCacheProviderId(apiKey: string, config: GitLabDuoWorkflowModelManagerConfig): string {
	// Mirror the exact inputs `discoverGitLabDuoWorkflowNamespace` keys off: explicit
	// namespace/project config OR the same env vars, then the git remote at the
	// effective cwd. Built-in discovery leaves the config fields empty, so the env +
	// resolved cwd terms are what actually distinguish two workspaces sharing a token.
	const namespaceId = config.namespaceId ?? Bun.env.GITLAB_DUO_NAMESPACE_ID ?? "";
	const projectId = config.projectId ?? Bun.env.GITLAB_DUO_PROJECT_ID ?? Bun.env.GITLAB_DUO_PROJECT_PATH ?? "";
	const cwd = config.cwd ?? process.cwd();
	const scope = [config.baseUrl ?? "", namespaceId, projectId, cwd].join("\u0000");
	return `gitlab-duo-agent:${Bun.hash(`${apiKey}\u0000${scope}`).toString(36)}`;
}

// Devin (Codeium Cascade)
// ---------------------------------------------------------------------------

export interface DevinModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
	fetch?: DevinModelDiscoveryOptions["fetch"];
}

export function devinModelManagerOptions(config: DevinModelManagerConfig = {}): ModelManagerOptions<"devin-agent"> {
	const { apiKey, baseUrl, fetch } = config;
	const staticModels = seedModels<"devin-agent">("devin");
	return {
		providerId: "devin",
		cacheProviderId: resolveModelCacheProviderId("devin"),
		// A configured host serves its own Cascade deployment; keep the seed on it.
		staticModels:
			baseUrl === undefined || baseUrl === DEVIN_DEFAULT_BASE_URL
				? staticModels
				: staticModels.map(model => ({ ...model, baseUrl })),
		...(apiKey ? { dynamicModelsAuthoritative: true } : undefined),
		...(apiKey
			? {
					fetchDynamicModels: async () => {
						const { fetchDevinModels } = await devinDiscovery();
						return fetchDevinModels({ apiKey, baseUrl, fetch });
					},
				}
			: undefined),
	};
}

const devinDiscovery = once(() => import("../discovery/devin"));

// ---------------------------------------------------------------------------
// Synthetic role providers
// ---------------------------------------------------------------------------

export function localModelManagerOptions(): ModelManagerOptions<"local-inference"> {
	return {
		providerId: "local",
		cacheProviderId: resolveModelCacheProviderId("local"),
		staticModels: seedModels<"local-inference">("local"),
	};
}

export function webModelManagerOptions(): ModelManagerOptions<"web-search"> {
	return {
		providerId: "web",
		cacheProviderId: resolveModelCacheProviderId("web"),
		staticModels: seedModels<"web-search">("web"),
	};
}

/** Cloudflare Workers AI judges: the authored Clef rows; the account id resolves per request. */
export function cloudflareWorkersAiModelManagerOptions(): ModelManagerOptions<"workers-ai-systemone"> {
	return {
		providerId: "cloudflare-workers-ai",
		cacheProviderId: resolveModelCacheProviderId("cloudflare-workers-ai"),
		staticModels: seedModels<"workers-ai-systemone">("cloudflare-workers-ai"),
	};
}

/** Liquid AI judges: the authored d1 rows. */
export function liquidModelManagerOptions(): ModelManagerOptions<"liquid-systemone"> {
	return {
		providerId: "liquid",
		cacheProviderId: resolveModelCacheProviderId("liquid"),
		staticModels: seedModels<"liquid-systemone">("liquid"),
	};
}

/** Nace Drex judges: the authored Drex rows. */
export function naceModelManagerOptions(): ModelManagerOptions<"nace-systemone"> {
	return {
		providerId: "nace",
		cacheProviderId: resolveModelCacheProviderId("nace"),
		staticModels: seedModels<"nace-systemone">("nace"),
	};
}

/**
 * SubQ serves both chat Savant rows and judge Snap rows. `api-routes` selects
 * the wire; the authored rows keep the picker populated before a key resolves
 * and after `/v1/models` is unreachable. A configured base URL moves the rows
 * and the discovery probe to the proxy.
 */
export function subqModelManagerOptions(config: ModelManagerConfig = {}): ModelManagerOptions<Api> {
	const { apiKey, fetch } = config;
	const baseUrl = normalizeSubqBaseUrl(config.baseUrl);
	const systemOneBaseUrl = subqSystemOneBaseUrl(baseUrl);
	return {
		providerId: "subq",
		cacheProviderId: resolveModelCacheProviderId("subq", { apiKey, baseUrl }),
		staticModels: seedModels<Api>("subq").map(model => ({
			...model,
			baseUrl: model.api === "subq-systemone" ? systemOneBaseUrl : baseUrl,
		})),
		...(apiKey
			? {
					dynamicModelsAuthoritative: true,
					fetchDynamicModels: signal => fetchSubqModels({ apiKey, baseUrl, signal, fetch }),
				}
			: undefined),
	};
}

/** Credentials and endpoint overrides for the TypeSafe catalog manager. */
export interface TypeSafeModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
	fetch?: FetchImpl;
}

/**
 * Discover account-visible judge models while keeping the bundled offline seed. `GET /v1/models` lists
 * only aliases, yet TypeSafe accepts versioned ids whether or not they are listed, so a successful
 * discovery is extended with the seed rows it omits instead of pruning them as
 * `dynamicModelsAuthoritative` otherwise would.
 */
export function typesafeModelManagerOptions(config: TypeSafeModelManagerConfig = {}): ModelManagerOptions<"typesafe"> {
	const { apiKey } = config;
	const envBaseUrl = Bun.env.TYPESAFE_BASE_URL?.trim();
	const baseUrl = (config.baseUrl ?? (envBaseUrl || TYPESAFE_DEFAULT_BASE_URL)).replace(/\/+$/, "");
	const staticModels = seedModels<"typesafe">("typesafe").map(model => ({ ...model, baseUrl }));
	return {
		providerId: "typesafe",
		cacheProviderId: resolveModelCacheProviderId("typesafe"),
		staticModels,
		...(apiKey ? { dynamicModelsAuthoritative: true } : undefined),
		...(apiKey
			? {
					fetchDynamicModels: async () => {
						const discovered = await fetchTypeSafeModels({ apiKey, baseUrl, fetch: config.fetch });
						if (!discovered) return discovered;
						const listed = new Set(discovered.map(model => model.id));
						return [...discovered, ...staticModels.filter(model => !listed.has(model.id))];
					},
				}
			: undefined),
	};
}
// ---------------------------------------------------------------------------
// Kiro
// ---------------------------------------------------------------------------

export interface KiroDiscoveryAccount {
	apiKey: string;
	accountKey?: string;
}

export interface KiroModelManagerConfig {
	apiKey?: string;
	fetch?: FetchImpl;
	resolveAccounts?: () => Promise<readonly KiroDiscoveryAccount[] | null>;
}

export function kiroModelManagerOptions(config: KiroModelManagerConfig = {}): ModelManagerOptions<"kiro-api"> {
	const { apiKey, fetch, resolveAccounts } = config;
	const discover = (key: string) => fetchKiroModels({ credential: decodeKiroCredential(key), fetch });
	return {
		providerId: "kiro",
		staticModels: [],
		dynamicModelsAuthoritative: true,
		cacheProviderId: resolveModelCacheProviderId("kiro", { apiKey }),
		// A credential that does not decode throws; the model manager keeps the last cache.
		...(resolveAccounts
			? {
					fetchDynamicModels: async () => {
						const accounts = await resolveAccounts();
						if (!accounts || accounts.length === 0) return null;
						const rosters = await Promise.all(accounts.map(account => discover(account.apiKey)));
						const tagAccess = accounts.every(account => account.accountKey !== undefined);
						const catalogs: ModelSpec<"kiro-api">[][] = [];
						for (const [i, models] of rosters.entries()) {
							if (!models) return null;
							const accountKey = accounts[i].accountKey;
							catalogs.push(
								tagAccess && accountKey !== undefined
									? models.map(model => ({ ...model, accountAccess: { [accountKey]: {} } }))
									: models,
							);
						}
						return unionAccountCatalogs(catalogs);
					},
				}
			: apiKey
				? { fetchDynamicModels: async () => discover(apiKey) }
				: undefined),
	};
}

// ---------------------------------------------------------------------------
// Antigravity CLI
// ---------------------------------------------------------------------------

export interface AntigravityCliDiscoveryAccount {
	apiKey: string;
	/** `oauthAccountKey` tag used in `accountAccess`. */
	accountKey?: string;
	/** Email-first stable account scope from `antigravityCliAccountScope` used for cache membership. */
	cacheKey?: string;
}

export interface AntigravityCliModelManagerConfig {
	apiKey?: string;
	/**
	 * Stable keys of the account set this manager's cached union belongs to.
	 * Keys `cacheProviderId` by the whole set, not the preflight key, so removing
	 * or adding an account misses unions cached for a different account set.
	 */
	accountKeys?: readonly string[];
	resolveAccounts?: () => Promise<readonly AntigravityCliDiscoveryAccount[] | null>;
	/** Return the advertised ACP `model` option values, or `undefined` when no roster was reported. */
	listModels?: (apiKey: string, signal?: AbortSignal) => Promise<readonly string[] | undefined>;
}

/**
 * Map `agy acp`'s advertised `model` config option values to bundled chat model specs.
 *
 * Exact catalog ids match before effort-suffix collapse so ids whose suffix is
 * part of the model name (`gpt-oss-120b-medium`) stay intact. Non-catalog entries
 * such as `gemini-4-carbon-disabled` and orchestrators are ignored. When a model
 * is advertised only through effort-suffixed ids, its thinking ladder is narrowed
 * to those advertised efforts, and the model is omitted when none of its effort
 * levels was advertised (chat resolves efforts with the same suffix collapse).
 */
export function mapAntigravityCliRoster(advertised: readonly string[]): ModelSpec<"antigravity-acp">[] {
	const bundled = getBundledModels("antigravity-cli").filter(
		(model): model is Model<"antigravity-acp"> => model.api === "antigravity-acp",
	);
	const bundledChat = bundled.filter(model => modelKind(model) === "chat");
	const bundledNonChat = bundled.filter(model => modelKind(model) !== "chat");
	const byId = new Map<string, Model<"antigravity-acp">>(bundledChat.map(model => [model.id, model]));
	const bareIds = new Set<string>();
	const advertisedEfforts = new Map<string, Set<Effort>>();

	for (const value of advertised) {
		if (byId.has(value)) {
			bareIds.add(value);
			continue;
		}
		const collapsed = collapseVariantId("antigravity-cli", value);
		if (collapsed.effort !== undefined && collapsed.effort !== "off" && byId.has(collapsed.logicalId)) {
			let efforts = advertisedEfforts.get(collapsed.logicalId);
			if (!efforts) {
				efforts = new Set();
				advertisedEfforts.set(collapsed.logicalId, efforts);
			}
			efforts.add(collapsed.effort);
		}
	}

	const specs: ModelSpec<"antigravity-acp">[] = [];
	for (const model of bundledChat) {
		const isBare = bareIds.has(model.id);
		const efforts = advertisedEfforts.get(model.id);
		if (!isBare && !efforts) continue;
		const spec = toModelSpec(model);
		if (!isBare) {
			if (!efforts || !spec.thinking) continue;
			const narrowed = spec.thinking.efforts.filter(effort => efforts.has(effort));
			if (narrowed.length === 0) continue;
			spec.thinking = {
				...spec.thinking,
				efforts: narrowed,
				defaultLevel:
					spec.thinking.defaultLevel && narrowed.includes(spec.thinking.defaultLevel)
						? spec.thinking.defaultLevel
						: narrowed[0],
			};
		}
		specs.push(spec);
	}
	// Keep non-chat rows (e.g. image generation) in the resolved catalog so a
	// checked empty chat roster stays non-empty and is cached as authoritative
	// instead of reverting to bundled chat models on the next lookup.
	for (const model of bundledNonChat) specs.push(toModelSpec(model));
	return specs;
}

/**
 * Union confirmed per-account catalogs while keeping every advertised effort
 * ladder servable by the accounts tagged on it. Effort availability is per
 * account, but credential selection and session affinity route per model id and
 * tag set: merging ladders over `{A, B}` would let B's `high` be requested on A,
 * which only offers `medium`. Only the intersection of effort ladders is
 * advertised across every account listing a model; when that intersection is
 * empty, only the accounts that serve the first account's whole ladder stay
 * tagged on that row.
 */
function unionAntigravityCliCatalogs(
	catalogs: readonly (readonly ModelSpec<"antigravity-acp">[])[],
): ModelSpec<"antigravity-acp">[] {
	const merged = unionAccountCatalogs(catalogs);
	if (catalogs.length <= 1) return merged;
	return merged.map(model => {
		const thinking = model.thinking;
		if (modelKind(model) !== "chat" || !thinking?.efforts.length) return model;
		const entries: { thinking: NonNullable<Model["thinking"]>; accountAccess: Model["accountAccess"] }[] = [];
		for (const catalog of catalogs) {
			const entry = catalog.find(candidate => candidate.id === model.id);
			if (entry?.thinking?.efforts.length) {
				entries.push({ thinking: entry.thinking, accountAccess: entry.accountAccess });
			}
		}
		if (entries.length <= 1) return model;
		const common = thinking.efforts.filter(effort => entries.every(entry => entry.thinking.efforts.includes(effort)));
		if (common.length > 0) {
			const defaultLevel =
				thinking.defaultLevel && common.includes(thinking.defaultLevel) ? thinking.defaultLevel : common[0];
			return { ...model, thinking: { ...thinking, efforts: common, defaultLevel } };
		}
		const first = entries[0];
		const accountAccess: Record<string, NonNullable<Model["accountAccess"]>[string]> = {};
		for (const entry of entries) {
			if (entry.accountAccess && first.thinking.efforts.every(effort => entry.thinking.efforts.includes(effort))) {
				Object.assign(accountAccess, entry.accountAccess);
			}
		}
		return {
			...model,
			thinking: { ...first.thinking },
			...(model.accountAccess ? { accountAccess } : {}),
		};
	});
}

/**
 * Antigravity CLI discovery manager. When every account reports a roster, the
 * authoritative union of confirmed rosters is cached under the account-set
 * scope. Mixed results (some accounts omit the `model` option) are defined as:
 * confirmed rosters keep their own narrowed ladders and `accountAccess` tags,
 * while each unknown-roster account contributes the bundled chat fallback rows
 * tagged only to that unknown-roster account; rows never go to accounts whose
 * confirmed roster lacks them. When no account reports a roster, returns `null`
 * so the prior cache or untagged bundled fallback is kept (never cached as
 * authoritative).
 */
export function antigravityCliModelManagerOptions(
	config: AntigravityCliModelManagerConfig = {},
): ModelManagerOptions<"antigravity-acp"> {
	const { apiKey, accountKeys, resolveAccounts, listModels } = config;
	const discover = async (key: string, signal?: AbortSignal) => {
		if (!listModels) return null;
		const advertised = await listModels(key, signal);
		return advertised === undefined ? null : mapAntigravityCliRoster(advertised);
	};
	return {
		providerId: "antigravity-cli",
		cacheProviderId: resolveModelCacheProviderId(
			"antigravity-cli",
			accountKeys && accountKeys.length > 0 ? { accountKeys } : { apiKey },
		),
		dynamicModelsAuthoritative: true,
		...(resolveAccounts && listModels
			? {
					fetchDynamicModels: async signal => {
						if (signal?.aborted) return null;
						const resolved = await resolveAccounts();
						if (!resolved || resolved.length === 0 || signal?.aborted) return null;
						// Keep the unioned rows within the account set named by cacheProviderId.
						const scopedKeys = accountKeys && accountKeys.length > 0 ? new Set(accountKeys) : undefined;
						const accounts = scopedKeys
							? resolved.filter(account => account.cacheKey !== undefined && scopedKeys.has(account.cacheKey))
							: resolved;
						if (accounts.length === 0) return null;
						const rosters = await Promise.all(accounts.map(account => discover(account.apiKey, signal)));
						if (signal?.aborted) return null;
						const tagAccess = accounts.every(account => account.accountKey !== undefined);
						const taggedCatalogs: (ModelSpec<"antigravity-acp">[] | null)[] = [];
						for (let i = 0; i < accounts.length; i++) {
							const models = rosters[i];
							const accountKey = accounts[i].accountKey;
							if (models === null || !tagAccess || accountKey === undefined) {
								taggedCatalogs.push(models);
							} else {
								taggedCatalogs.push(
									models.map(model =>
										modelKind(model) === "chat" ? { ...model, accountAccess: { [accountKey]: {} } } : model,
									),
								);
							}
						}
						const confirmed: ModelSpec<"antigravity-acp">[][] = [];
						for (const models of taggedCatalogs) {
							if (models !== null) confirmed.push(models);
						}
						if (confirmed.length === 0) return null;
						if (confirmed.length === taggedCatalogs.length) {
							return unionAntigravityCliCatalogs(confirmed);
						}

						const confirmedUnion = unionAntigravityCliCatalogs(confirmed);
						const confirmedIds = new Set(confirmedUnion.map(model => model.id));
						const fallbackChat = getBundledModels("antigravity-cli")
							.filter(
								(model): model is Model<"antigravity-acp"> =>
									model.api === "antigravity-acp" && modelKind(model) === "chat",
							)
							.map(model => toModelSpec(model));
						const fallbackCatalogs: ModelSpec<"antigravity-acp">[][] = [];
						for (let i = 0; i < taggedCatalogs.length; i++) {
							if (taggedCatalogs[i] !== null) continue;
							const accountKey = accounts[i].accountKey;
							fallbackCatalogs.push(
								tagAccess && accountKey !== undefined
									? fallbackChat.map(model => ({ ...model, accountAccess: { [accountKey]: {} } }))
									: fallbackChat,
							);
						}
						const fallbackRows = unionAccountCatalogs(fallbackCatalogs).filter(
							model => modelKind(model) === "chat" && !confirmedIds.has(model.id),
						);
						return [...confirmedUnion, ...fallbackRows];
					},
				}
			: apiKey && listModels
				? { fetchDynamicModels: signal => discover(apiKey, signal) }
				: undefined),
	};
}
